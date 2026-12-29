import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  selectBrowser, reviewArgs, chromeDrivers, resolveChromeProfile, chromeEnv, createChromeRunner,
} from '../../lib/chrome-browser.mjs';
import { launchOptions, runChromeSlot, createChromeHostSession } from '../../lib/chrome-host.mjs';
import { chromeTaskSpace } from '../../lib/chrome-task.mjs';
import { createChromePages, chromeSelector, allowRequest, classifyRequest } from '../../lib/chrome-pages.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const platform = name => path.join(root, 'platforms', name + '.mjs');
const slot = { scriptPath: platform('weibo') };
const review = { target: 'weibo.post', allowed_endpoint: 'handoff', transport: 'ego-lite' };

function makeEl({
  tagName = 'BUTTON',
  textContent = '',
  attrs = {},
  type = '',
  form = null,
  isContentEditable = false,
  parentElement = null,
  shadowRoot = null,
  contentDocument = null,
  contentWindow = null,
  rect = { left: 0, top: 0, width: 80, height: 30 },
} = {}) {
  return {
    nodeType: 1,
    tagName,
    type,
    form,
    isContentEditable,
    textContent,
    value: attrs.value ?? '',
    parentElement,
    parentNode: parentElement,
    shadowRoot,
    contentDocument,
    contentWindow,
    clientLeft: 0,
    clientTop: 0,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
    getRootNode() { return { host: null }; },
    querySelector() { return null; },
    getBoundingClientRect() { return rect; },
  };
}

function assertNoReviewGuard(raw) {
  assert.equal(Object.getOwnPropertyNames(raw.win.window).some(k => k.startsWith('__review_')), false);
  assert.equal(Object.getOwnPropertyNames(raw.win).some(k => k.startsWith('__review_')), false);
  assert.equal(vm.runInContext('Object.getOwnPropertyNames(window).some(k => k.startsWith("__review_"))', raw.win), false);
}

function assertHasReviewGuard(raw) {
  assert.equal(Object.getOwnPropertyNames(raw.win.window).some(k => k.startsWith('__review_')), true);
  assert.equal(vm.runInContext('Object.getOwnPropertyNames(window).some(k => k.startsWith("__review_"))', raw.win), true);
}

function fakeContext(opts = {}) {
  const created = [];
  const contextInitScripts = [];
  let contextScriptSeq = 0;

  function createDoc(page, { opener = null } = {}) {
    const stats = { formSubmits: 0, formRequestSubmits: 0, domClicks: 0 };
    const HTMLFormElement = function HTMLFormElement() {};
    HTMLFormElement.prototype.submit = function () { stats.formSubmits += 1; };
    HTMLFormElement.prototype.requestSubmit = function () { stats.formRequestSubmits += 1; };
    const HTMLElement = function HTMLElement() {};
    HTMLElement.prototype.click = function () { stats.domClicks += 1; };
    const document = {
      addEventListener() {},
      removeEventListener() {},
      activeElement: null,
      elementFromPoint: (x, y) => page.pointLookup(x, y),
    };
    // Keep window as a dedicated non-contextified object so Object.defineProperty/delete
    // follow standard ECMAScript semantics without Node vm ContextifyContext sandbox desync.
    const windowObj = {
      opener,
      document,
      addEventListener() {},
      removeEventListener() {},
    };
    windowObj.window = windowObj;
    const sandbox = {
      window: windowObj,
      opener,
      HTMLFormElement,
      HTMLElement,
      addEventListener: windowObj.addEventListener,
      removeEventListener: windowObj.removeEventListener,
      getComputedStyle: () => ({ paddingLeft: '0px', paddingTop: '0px' }),
      document,
    };
    const win = vm.createContext(sandbox);
    win.__stats = stats;
    return win;
  }

  const context = {
    pages: () => { throw new Error('must never enumerate a persistent context'); },
    contextInitScripts,
    async addInitScript(source) {
      if (opts.failContextInitScript) throw new Error('context addInitScript failed');
      const entry = { id: ++contextScriptSeq, source, disposed: false };
      contextInitScripts.push(entry);
      if (opts.noDisposableInitScript) return undefined;
      return {
        async dispose() { entry.disposed = true; },
      };
    },
    async newPage({ opener } = {}) {
      const pageInitScripts = [];
      const cdpScripts = new Map();
      const cdpCalls = [];
      let currentUrl = 'about:blank';
      let elements = {};
      let pointMap = new Map();
      let activeElement = null;
      const calls = { clicks: [], fills: [], mouseClicks: [], keyPresses: [], keyTypes: [], gotoOrder: [] };
      const page = new EventEmitter();
      page._pageEnabled = false;
      page._cdpSeq = 0;
      let win = createDoc(page, { opener });

      function runNewDocScripts() {
        if (opts.dropInitScriptsOnNav) return;
        for (const s of contextInitScripts) {
          if (!s.disposed) vm.runInContext(s.source, win);
        }
        for (const s of pageInitScripts) {
          if (!s.disposed) vm.runInContext(s.source, win);
        }
        if (page._pageEnabled) {
          for (const src of cdpScripts.values()) vm.runInContext(src, win);
        }
      }

      const mainFrame = {
        isDetached: () => !!page.closed,
        childFrames: () => page._childFrames,
        async evaluate(fnOrExpr, arg) {
          if (opts.onMainEvaluate) opts.onMainEvaluate(page);
          if (typeof fnOrExpr === 'string') return vm.runInContext(fnOrExpr, win);
          const compiled = vm.runInContext('(' + fnOrExpr.toString() + ')', win);
          return compiled(arg);
        },
      };

      Object.assign(page, {
        _childFrames: [],
        calls,
        cdpCalls,
        pageInitScripts,
        cdpScripts,
        setElements(map) { elements = map; },
        setPoint(x, y, el) { pointMap.set(x + ',' + y, el); },
        setActiveElement(el) { activeElement = el; win.document.activeElement = el; },
        pointLookup(x, y) { return pointMap.get(x + ',' + y) ?? null; },
        isClosed: () => !!page.closed,
        close: async () => { page.closed = true; },
        url: () => currentUrl,
        title: async () => 'Fake',
        mainFrame: () => mainFrame,
        frames: () => [mainFrame, ...page._childFrames],
        route: async (_pattern, handler) => { page.routed = true; page._routeHandler = handler; },
        unroute: async () => { page.unrouted = true; page._routeHandler = null; },
        simulateRoute({ url, method = 'GET', resourceType = 'fetch', isNavigation = false, isMainFrame = false, postData = '', headers = {} }) {
          let action = null;
          const req = {
            url: () => url,
            method: () => method,
            resourceType: () => resourceType,
            isNavigationRequest: () => isNavigation,
            frame: () => (isMainFrame ? mainFrame : { isDetached: () => false }),
            postData: () => postData,
            headers: () => headers,
          };
          const route = {
            request: () => req,
            continue: () => { action = 'continue'; },
            abort: (reason) => { action = 'abort:' + reason; },
          };
          if (page._routeHandler) page._routeHandler(route);
          return action;
        },
        async addInitScript(source) {
          if (opts.failAddInitScript) throw new Error('addInitScript failed');
          const entry = { source, disposed: false };
          pageInitScripts.push(entry);
          if (opts.noDisposableInitScript) return undefined;
          return {
            async dispose() { entry.disposed = true; },
          };
        },
        simulateNavigation(url = 'https://example.test/switched') {
          currentUrl = url;
          win = createDoc(page);
          win.document.activeElement = activeElement;
          runNewDocScripts();
          page.emit('framenavigated', mainFrame);
        },
        async goto(url) {
          calls.gotoOrder.push({
            url,
            hadPageInitScript: pageInitScripts.some(s => !s.disposed),
            hadPageEnable: page._pageEnabled,
            hadCdpScript: cdpScripts.size > 0,
          });
          currentUrl = url;
          win = createDoc(page);
          win.document.activeElement = activeElement;
          runNewDocScripts();
          page.emit('framenavigated', mainFrame);
        },
        async reload() {
          win = createDoc(page);
          win.document.activeElement = activeElement;
          runNewDocScripts();
          page.emit('framenavigated', mainFrame);
        },
        evaluate: (fnOrExpr, arg) => mainFrame.evaluate(fnOrExpr, arg),
        locator(selector) {
          const makeLoc = () => ({
            first: () => makeLoc(),
            async evaluate(fn, arg) {
              if (opts.onLocatorEvaluate) opts.onLocatorEvaluate(page, selector);
              const el = elements[selector] || makeEl({ tagName: 'BUTTON', textContent: 'Safe' });
              el.ownerDocument = { defaultView: win.window };
              const compiled = vm.runInContext('(' + fn.toString() + ')', win);
              return compiled(el, arg);
            },
            async click(clickOpts) { calls.clicks.push({ selector, clickOpts }); },
            async fill(val, fillOpts) { calls.fills.push({ selector, val, fillOpts }); },
            async waitFor() {},
            async setInputFiles() {},
            async elementHandle() { return null; },
          });
          return makeLoc();
        },
        keyboard: {
          async press(key, keyOpts) { calls.keyPresses.push({ key, keyOpts }); },
          async type(text, typeOpts) { calls.keyTypes.push({ text, typeOpts }); },
          async insertText() {},
        },
        mouse: {
          async click(x, y, clickOpts) { calls.mouseClicks.push({ x, y, clickOpts }); },
          async move() {},
          async down() {},
          async up() {},
        },
        waitForEvent: async () => { throw new Error('chooser timeout'); },
      });
      // Define accessors after Object.assign so navigation updates page.win live.
      Object.defineProperty(page, 'win', { get() { return win; }, enumerable: true, configurable: true });
      Object.defineProperty(page, 'pageEnabled', { get() { return page._pageEnabled; }, enumerable: true, configurable: true });

      // Run context bootstrap scripts immediately on page creation (mirrors Playwright).
      if (!opts.dropInitScriptsOnNav) {
        for (const s of contextInitScripts) {
          if (!s.disposed) vm.runInContext(s.source, win);
        }
      }
      created.push(page);
      return page;
    },
    newCDPSession: async page => ({
      async send(method, params) {
        page.cdpCalls.push({ method, params });
        if (method === 'Page.enable') {
          if (opts.failCdpEnable) throw new Error('Page.enable failed');
          page._pageEnabled = true;
          return {};
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') {
          if (opts.failCdpAddScript) throw new Error('CDP addScript failed');
          const id = 'cdp-' + (++page._cdpSeq);
          page.cdpScripts.set(id, params.source);
          return { identifier: id };
        }
        if (method === 'Page.removeScriptToEvaluateOnNewDocument') {
          page.cdpScripts.delete(params.identifier);
          return {};
        }
        if (typeof opts.onCdpSend === 'function') {
          const custom = await opts.onCdpSend(method, params, page);
          if (custom !== undefined) return custom;
        }
        return {};
      },
      detach: async () => { page.detached = true; },
    }),
  };
  return { context, created };
}

test('Ego remains default, no implicit fallback, browser whitelist matches canonical routes', () => {
  const old = process.env.PUBLISH_KIT_BROWSER;
  try {
    delete process.env.PUBLISH_KIT_BROWSER;
    assert.equal(selectBrowser(), 'ego-lite');
    process.env.PUBLISH_KIT_BROWSER = 'chrome';
    assert.equal(selectBrowser(), 'chrome');
    assert.equal(selectBrowser('ego-lite'), 'ego-lite');
    for (const key of ['', 'default', 'edge', 'auto']) assert.throws(() => selectBrowser(key), /BROWSER_INVALID/);
  } finally {
    if (old === undefined) delete process.env.PUBLISH_KIT_BROWSER;
    else process.env.PUBLISH_KIT_BROWSER = old;
  }
  const dir = path.join(root, 'schemas/targets');
  const browser = [];
  for (const name of fs.readdirSync(dir).filter(s => s.endsWith('.json'))) {
    const spec = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    const target = name.slice(0, -5);
    if (spec.default_transport === 'ego-lite') {
      browser.push(target);
      const scriptPath = path.join(root, spec.script);
      assert.equal(scriptPath, platform(chromeDrivers[target]));
      const args = reviewArgs({ scriptPath }, { ...review, target });
      assert.equal(args.handoff, true);
      assert.equal(args.autoPublish, false);
    } else if (spec.script) {
      assert.throws(() => reviewArgs({ scriptPath: path.join(root, spec.script) }), /DRIVER_INVALID/);
    }
  }
  assert.equal(browser.length, 16);
  assert.deepEqual(Object.keys(chromeDrivers).sort(), [...browser, 'wechat.article'].sort());
  assert.throws(() => reviewArgs({ scriptPath: platform('x-post') }), /DRIVER_INVALID/);
  assert.throws(() => reviewArgs({ scriptPath: platform('xiaohongshu') }), /DRIVER_INVALID/);
  assert.throws(() => reviewArgs({ scriptPath: path.join(root, 'weibo.mjs') }), /DRIVER_INVALID/);
  assert.equal(reviewArgs({ scriptPath: platform('wechat-article-browser'), args: { mode: 'html-paste' } },
    { ...review, target: 'wechat.article' }).mode, 'html-paste');
});

test('review restrictions apply before dependency resolution, in both args and job', async () => {
  for (const key of ['autoPublish', 'auto-publish', 'publish_probe', 'commitAt', 'schedule_at',
    'publishAt', 'trial', 'paidSwitch', 'pay', 'spaceId', 'takeOver', 'allowRepeat', 'force']) {
    assert.throws(() => reviewArgs({ ...slot, args: { [key]: true } }, review), /REVIEW_ONLY/);
    assert.throws(() => reviewArgs(slot, { ...review, fields: { [key]: true } }), /REVIEW_ONLY/);
  }
  for (const mode of ['draft', 'auto']) {
    assert.throws(() => reviewArgs({ ...slot, mode }, review), /REVIEW_ONLY/);
    assert.throws(() => reviewArgs({ ...slot, args: { mode } }, review), /REVIEW_ONLY/);
  }
  assert.throws(() => reviewArgs(slot, { ...review, allowed_endpoint: 'auto_publish' }), /REVIEW_ONLY/);
  assert.throws(() => reviewArgs(slot, { ...review, transport: 'api' }), /DRIVER_INVALID/);
  assert.throws(() => reviewArgs(slot, { ...review, target: 'x.post' }), /DRIVER_INVALID/);
  const runner = createChromeRunner({ profile: '' });
  await assert.rejects(runner.run({ ...slot, args: { autoPublish: true } }), /REVIEW_ONLY/);
  await assert.rejects(runner.run(slot), /PROFILE_INVALID/);
  runner.close();
  await assert.rejects(runner.run(slot), /CHROME_CLOSED/);
});

test('explicit isolated profile, sandbox and pipe only', () => {
  const base = path.join(os.tmpdir(), 'offline-' + process.pid);
  const dir = path.join(base, 'publish-kit', 'chrome-test-profile');
  assert.equal(resolveChromeProfile(dir, base), dir);
  for (const p of ['', '.', 'chrome-test-profile', base, path.join(base, 'Google/Chrome/User Data'),
    path.join(base, 'publish-kit/Default'), dir + path.sep + '..' + path.sep + 'chrome-profile']) {
    assert.throws(() => resolveChromeProfile(p, base), /PROFILE_INVALID/);
  }
  const opts = launchOptions(dir);
  assert.equal(opts.channel, 'chrome');
  assert.equal(opts.chromiumSandbox, true);
  assert.equal(opts.ignoreDefaultArgs, true);
  assert.ok(opts.args.includes('--remote-debugging-pipe'));
  assert.ok(opts.args.includes('--user-data-dir=' + dir));
  assert.doesNotMatch(opts.args.join(' '), /--(no-sandbox|remote-debugging-port|disable-web-security|ignore-certificate)/);
  assert.deepEqual(chromeEnv({ HOME: 'user', NODE_OPTIONS: 'hook', OTHER: 'hidden' }), { HOME: 'user' });
  assert.equal(chromeSelector('loc=css:#x'), '#x');
  assert.equal(chromeSelector('css=input[type=file]'), 'input[type=file]');
  assert.equal(allowRequest('file:///tmp/input'), false);
  assert.equal(allowRequest('not-a-valid-url'), false);
  assert.equal(allowRequest('https://example.test/api/publish', 'POST'), false);
  assert.equal(allowRequest('https://example.test/api/upload', 'POST'), true);
  assert.equal(allowRequest('https://www.xiaohongshu.com/'), false);
});

test('task and popup identity, timeout cleanup only for owned tabs, irreversible handoff', async () => {
  const { context, created } = fakeContext();
  const foreign = await context.newPage();
  const first = createChromePages(context);
  const task = await chromeTaskSpace(first.call)('review');
  const [page] = await task.pages();
  assert.equal(page.label, 'p1');
  assert.equal(await page.evaluate(() => 1), 1);
  await assert.rejects(page.cdp('Browser.grantPermissions'), /CDP_DENIED/);
  await assert.rejects(page.waitForFileChooser({ timeout: 1 }), /timeout/);
  await assert.rejects(task.adopt(foreign), /FOREIGN_PAGE/);
  created[1].emit('popup', await context.newPage({ opener: created[1].win.window }));
  const tabs = await task.tabs();
  assert.equal(tabs.length, 2);
  assert.equal(tabs[0].page, page);
  assert.equal((await task.pages())[1], tabs[1].page);
  await task.handOff();
  await assert.rejects(page.close(), /HANDED_OFF/);
  await first.release();
  await first.release({ close: true });
  assert.ok(created[1].detached && created[2].unrouted);
  const second = createChromePages(context);
  await chromeTaskSpace(second.call)('cancel');
  await second.release({ close: true });
  assert.deepEqual(created.map(p => !!p.closed), [false, false, false, true]);
  await assert.rejects(second.call({ op: 'newPage' }), /HANDED_OFF/);
  const controller = new AbortController();
  controller.abort();
  const result = await runChromeSlot(context, {}, controller.signal);
  assert.equal(result.timedOut, true);
  assert.equal(result.code, 1);
  assert.equal(created.length, 4);
});

test('real driver error reaches the matching attempt and receipt before any navigation', { timeout: 10000 }, async () => {
  const { context, created } = fakeContext();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-contract-'));
  const jobFile = path.join(temp, 'job.json');
  const receipt = path.join(temp, 'receipt.json');
  const job = {
    ...review, target: 'x.post', slot: 'x-post', contract_version: '1.0', run_id: 'offline',
    job_id: 'fake', input_digest: 'test', attempt: 2, receipt_file: receipt,
    fields: { body: 'x'.repeat(281) },
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    fs.writeFileSync(jobFile, JSON.stringify(job));
    const result = await runChromeSlot(context, {
      scriptPath: platform('x-post-browser'),
      args: { jobFile, resultFileAttempt: path.join(temp, 'x.attempt2.log'), stateless: true },
    }, controller.signal);
    assert.equal(result.code, 1);
    assert.equal(created.length, 0);
    const entry = JSON.parse(fs.readFileSync(receipt, 'utf8'));
    assert.equal(entry.job_id, job.job_id);
    assert.equal(entry.attempt, 2);
    assert.equal(entry.status, 'error');
    assert.match(entry.failure.message, /X_CHAR_LIMIT_EXCEEDED/);
    assert.deepEqual(entry, JSON.parse(fs.readFileSync(path.join(temp, 'x.attempt2.json'), 'utf8')));
  } finally {
    clearTimeout(timer);
    for (const file of ['job.json', 'receipt.json', 'x.attempt2.log', 'x.attempt2.json', 'x.json']) {
      fs.rmSync(path.join(temp, file), { force: true });
    }
    fs.rmdirSync(temp);
  }
});

test('automation layer rejects publish actions before click/keystroke while preserving safe actions and handoff autonomy', async () => {
  const { context, created } = fakeContext();
  const pages = createChromePages(context);
  const task = await chromeTaskSpace(pages.call)('review');
  const [p] = await task.pages();
  const raw = created[0];

  // Registration must happen before navigation: Page.enable precedes Page.addScriptToEvaluateOnNewDocument, and addInitScript is registered.
  await p.goto('https://example.test/compose');
  assert.equal(raw.calls.gotoOrder.length, 1);
  assert.equal(raw.calls.gotoOrder[0].hadPageInitScript, true);
  assert.equal(raw.calls.gotoOrder[0].hadPageEnable, true);
  assert.equal(raw.calls.gotoOrder[0].hadCdpScript, true);
  const enableIdx = raw.cdpCalls.findIndex(c => c.method === 'Page.enable');
  const addIdx = raw.cdpCalls.findIndex(c => c.method === 'Page.addScriptToEvaluateOnNewDocument');
  assert.ok(enableIdx >= 0 && addIdx > enableIdx);

  const dialog = makeEl({ tagName: 'DIV', textContent: 'Post', attrs: { role: 'dialog' } });
  const editor = makeEl({ tagName: 'DIV', textContent: '', attrs: { 'data-testid': 'tweetTextarea_0' }, isContentEditable: true, parentElement: dialog });
  const publishBtn = makeEl({ tagName: 'BUTTON', textContent: 'Post', attrs: { 'data-testid': 'tweetButton' }, parentElement: dialog });
  const submitBtn = makeEl({ tagName: 'BUTTON', textContent: 'Go', type: 'submit', attrs: { type: 'submit' }, form: {} });
  const confirmBtn = makeEl({ tagName: 'BUTTON', textContent: '确定' });
  const tabDiv = makeEl({ tagName: 'DIV', textContent: '发布文章' });
  const tagInput = makeEl({ tagName: 'INPUT', type: 'text' });

  raw.setElements({
    '#editor': editor,
    '#final': publishBtn,
    '#submit': submitBtn,
    '#confirm': confirmBtn,
    '#tab': tabDiv,
    '#tag': tagInput,
  });
  raw.setPoint(10, 10, editor);
  raw.setPoint(20, 20, publishBtn);
  raw.setPoint(30, 30, confirmBtn);

  // Normal controls succeed and reach the underlying browser layer.
  await p.click('#editor');
  await p.click('#confirm');
  await p.click('#tab');
  await p.fill('#tag', 'topic');
  await p.mouse.click(10, 10);
  await p.mouse.click(30, 30);
  raw.setActiveElement(tagInput);
  await p.keyboard.press('Enter');
  assert.equal(raw.calls.clicks.length, 3);
  assert.equal(raw.calls.fills.length, 1);
  assert.equal(raw.calls.mouseClicks.length, 2);
  assert.equal(raw.calls.keyPresses.length, 1);

  // Dangerous actions are rejected BEFORE invoking underlying click/mouse/keyboard methods.
  await assert.rejects(p.click('#final'), /CHROME_PUBLISH_BLOCKED/);
  await assert.rejects(p.click('#submit'), /CHROME_PUBLISH_BLOCKED/);
  await assert.rejects(p.mouse.click(20, 20), /CHROME_PUBLISH_BLOCKED/);
  raw.setActiveElement(publishBtn);
  await assert.rejects(p.keyboard.press('Enter'), /CHROME_PUBLISH_BLOCKED/);
  await assert.rejects(p.keyboard.press('Space'), /CHROME_PUBLISH_BLOCKED/);
  await assert.rejects(p.keyboard.press('Control+Enter'), /CHROME_PUBLISH_BLOCKED/);
  await assert.rejects(p.keyboard.press('Meta+Enter'), /CHROME_PUBLISH_BLOCKED/);
  assert.equal(raw.calls.clicks.length, 3);
  assert.equal(raw.calls.mouseClicks.length, 2);
  assert.equal(raw.calls.keyPresses.length, 1);

  // In-page programmatic form.submit() is blocked while guarded and reported as CHROME_PUBLISH_BLOCKED.
  await assert.rejects(p.evaluate(() => new HTMLFormElement().submit()), /CHROME_PUBLISH_BLOCKED/);
  assert.equal(raw.win.__stats.formSubmits, 0);

  // Because blocked attempts occurred, handoff/release latches CHROME_REVIEW_BLOCKED (no false success)
  // while still disposing init scripts and restoring prototypes for the human user.
  await assert.rejects(task.handOff(), /CHROME_REVIEW_BLOCKED/);
  assert.equal(raw.pageInitScripts.every(s => s.disposed), true);
  assert.equal(context.contextInitScripts.every(s => s.disposed), true);
  assert.equal(raw.cdpScripts.size, 0);
  assertNoReviewGuard(raw);
  // After handoff, human-side form.submit() and reloads are unblocked.
  vm.runInContext('new HTMLFormElement().submit()', raw.win);
  assert.equal(raw.win.__stats.formSubmits, 1);
  await raw.reload();
  assertNoReviewGuard(raw);
});

test('failure paths fail closed: init failure, missing guard after nav, document switch, Playwright <1.59 fallback, slot isolation', async () => {
  // 1. addInitScript failure fails closed during page creation.
  {
    const { context } = fakeContext({ failAddInitScript: true });
    const pages = createChromePages(context);
    await assert.rejects(chromeTaskSpace(pages.call)('init-fail-1'), /CHROME_GUARD_INIT_FAILED/);
    await pages.release({ close: true });
  }

  // 2. CDP Page.enable failure fails closed during page creation.
  {
    const { context } = fakeContext({ failCdpEnable: true });
    const pages = createChromePages(context);
    await assert.rejects(chromeTaskSpace(pages.call)('init-fail-2'), /CHROME_GUARD_INIT_FAILED/);
    await pages.release({ close: true });
  }

  // 3. Guard missing after navigation: goto/reload reject CHROME_GUARD_UNAVAILABLE and subsequent click/mouse/key never execute.
  {
    const { context, created } = fakeContext({ dropInitScriptsOnNav: true });
    const pages = createChromePages(context);
    const task = await chromeTaskSpace(pages.call)('nav-unguarded');
    const [p] = await task.pages();
    const raw = created[0];
    await assert.rejects(p.goto('https://example.test/after'), /CHROME_GUARD_UNAVAILABLE/);
    await assert.rejects(p.reload(), /CHROME_GUARD_UNAVAILABLE/);
    await assert.rejects(p.click('#confirm'), /CHROME_GUARD_UNAVAILABLE/);
    await assert.rejects(p.mouse.click(10, 10), /CHROME_GUARD_UNAVAILABLE/);
    await assert.rejects(p.keyboard.press('Enter'), /CHROME_GUARD_UNAVAILABLE/);
    await assert.rejects(p.evaluate(() => 1), /CHROME_GUARD_UNAVAILABLE/);
    assert.equal(raw.calls.clicks.length, 0);
    assert.equal(raw.calls.mouseClicks.length, 0);
    assert.equal(raw.calls.keyPresses.length, 0);
    await pages.release({ close: true });
  }

  // 4. Document switches mid-inspection: click stops with CHROME_GUARD_DOCUMENT_CHANGED and never clicks.
  {
    let triggerSwitch = false;
    const { context, created } = fakeContext({
      onLocatorEvaluate(page) {
        if (triggerSwitch) {
          triggerSwitch = false;
          page.simulateNavigation('https://example.test/replaced');
        }
      },
    });
    const pages = createChromePages(context);
    const task = await chromeTaskSpace(pages.call)('doc-switch');
    const [p] = await task.pages();
    const raw = created[0];
    await p.goto('https://example.test/start');
    triggerSwitch = true;
    await assert.rejects(p.click('#confirm'), /CHROME_GUARD_DOCUMENT_CHANGED/);
    assert.equal(raw.calls.clicks.length, 0);
    await pages.release({ close: true });
  }

  // 5. Playwright <1.59 fallback (addInitScript returns undefined): handoff registers release fallback so reload stays unblocked.
  {
    const { context, created } = fakeContext({ noDisposableInitScript: true });
    const pages = createChromePages(context);
    const task = await chromeTaskSpace(pages.call)('legacy-pw');
    const [p] = await task.pages();
    const raw = created[0];
    await p.goto('https://example.test/compose');
    assertHasReviewGuard(raw);
    await task.handOff();
    assert.equal(raw.pageInitScripts.length, 2);
    assertNoReviewGuard(raw);
    await raw.reload();
    assertNoReviewGuard(raw);
  }

  // 6. Premature release protection: handing off slot A never releases slot B's active guard.
  {
    const { context, created } = fakeContext();
    const slotA = createChromePages(context);
    const slotB = createChromePages(context);
    const taskA = await chromeTaskSpace(slotA.call)('slot-a');
    const taskB = await chromeTaskSpace(slotB.call)('slot-b');
    const [pA] = await taskA.pages();
    const [pB] = await taskB.pages();
    await pA.goto('https://example.test/a');
    await pB.goto('https://example.test/b');
    await taskA.handOff();
    assertNoReviewGuard(created[0]);
    assertHasReviewGuard(created[1]);
    const publishBtn = makeEl({ tagName: 'BUTTON', textContent: '发布' });
    created[1].setElements({ '#pub': publishBtn });
    await assert.rejects(pB.click('#pub'), /CHROME_PUBLISH_BLOCKED/);
    assert.equal(created[1].calls.clicks.length, 0);
    await assert.rejects(slotB.release({ close: true }), /CHROME_REVIEW_BLOCKED/);
  }
});

test('review network guard avoids false CHROME_REVIEW_BLOCKED on telemetry/draft/subframe traffic while blocking publish & XHS', async () => {
  // 1. Background telemetry, sendBeacon pings, and non-publish /publish/<safe-subpath> endpoints are allowed.
  for (const [url, method, opts] of [
    ['https://apm.zhihu.com/api/v1/send', 'POST', { resourceType: 'xhr' }],
    ['https://zhihu-web-analytics.zhihu.com/api/v2/za/send', 'POST', { resourceType: 'fetch' }],
    ['https://www.zhihu.com/api/v4/za/logs/send', 'POST', { resourceType: 'fetch' }],
    ['https://mon.zijieapi.com/monitor_browser/collect/send', 'POST', { resourceType: 'fetch' }],
    ['https://mcs.zijieapi.com/v1/submit', 'POST', { resourceType: 'xhr' }],
    ['https://www.zhihu.com/api/v4/beacon/send', 'POST', { resourceType: 'ping' }],
    ['https://creator.douyin.com/web/api/media/publish/draft/save', 'POST', { resourceType: 'xhr' }],
    ['https://creator.douyin.com/web/api/media/publish/config', 'POST', { resourceType: 'fetch' }],
    ['https://creator.douyin.com/web/api/media/publish/check', 'POST', { resourceType: 'fetch' }],
    ['https://creator.douyin.com/aweme/v1/open/publish/limit_app_groups/', 'POST', { resourceType: 'xhr' }],
  ]) {
    const verdict = classifyRequest(url, method, undefined, opts);
    assert.equal(verdict.allow, true, `expected safe background request allowed: ${method} ${url}`);
    assert.equal(verdict.latch, false);
  }

  // 2. Real publish, payment, schedule, submit, statuses/send, and Xiaohongshu requests remain hard-blocked & latched.
  for (const [url, method, opts] of [
    ['https://example.test/api/publish', 'POST', {}],
    ['https://example.test/api/publish/now', 'POST', {}],
    ['https://creator.douyin.com/web/api/media/publish/draft/publish', 'POST', {}],
    ['https://creator.douyin.com/web/api/media/publish/draft/submit', 'POST', {}],
    ['https://creator.douyin.com/aweme/v1/open/publish/', 'POST', { resourceType: 'xhr' }],
    ['https://creator.douyin.com/aweme/v1/open/publish/limit_app_groups/publish', 'POST', { resourceType: 'xhr' }],
    ['https://creator.douyin.com/aweme/v1/open/publish/limit_app_groups/create', 'POST', { resourceType: 'xhr' }],
    ['https://creator.douyin.com/aweme/v1/open/publish/limit_app_groups/submit', 'POST', { resourceType: 'xhr' }],
    ['https://weibo.com/ajax/statuses/send', 'POST', {}],
    ['https://weibo.com/ajax/statuses/send', 'POST', { resourceType: 'ping' }],
    ['https://x.com/i/api/graphql/abc/createTweet', 'POST', {}],
    ['https://example.test/api/pay', 'POST', { resourceType: 'ping' }],
    ['https://example.test/api/schedule', 'POST', {}],
    ['https://www.xiaohongshu.com/explore', 'GET', {}],
    ['http://www.xiaohongshu.com/pixel.gif', 'GET', { resourceType: 'image' }],
    ['http://example.test/insecure', 'GET', { isNavigation: true, isMainFrame: true }],
  ]) {
    const verdict = classifyRequest(url, method, undefined, opts);
    assert.equal(verdict.allow, false, `expected dangerous request blocked: ${method} ${url}`);
    assert.equal(verdict.latch, true, `expected dangerous request latched: ${method} ${url}`);
  }

  // 3. End-to-end slot handoff succeeds when Zhihu/Douyin telemetry, non-publish draft/config POSTs,
  //    or non-XHS http tracking subframes fire during fill.
  {
    const { context, created } = fakeContext();
    const pages = createChromePages(context);
    const task = await chromeTaskSpace(pages.call)('zhihu-douyin-clean');
    const [p] = await task.pages();
    const raw = created[0];
    await p.goto('https://www.zhihu.com/creator');
    assert.equal(raw.simulateRoute({ url: 'https://apm.zhihu.com/api/v1/send', method: 'POST', resourceType: 'ping' }), 'continue');
    assert.equal(raw.simulateRoute({ url: 'https://creator.douyin.com/web/api/media/publish/draft/save', method: 'POST', resourceType: 'xhr' }), 'continue');
    assert.equal(raw.simulateRoute({ url: 'https://creator.douyin.com/aweme/v1/open/publish/limit_app_groups/', method: 'POST', resourceType: 'xhr' }), 'continue');
    assert.equal(raw.simulateRoute({ url: 'http://tracker.example/subframe', method: 'GET', isNavigation: true, isMainFrame: false }), 'abort:blockedbyclient');
    await task.handOff();
    assertNoReviewGuard(raw);
  }

  // 4. End-to-end slot handoff STILL fails closed with CHROME_REVIEW_BLOCKED if a real publish POST or XHS request occurs.
  {
    const { context, created } = fakeContext();
    const pages = createChromePages(context);
    const task = await chromeTaskSpace(pages.call)('real-publish-blocked');
    const [p] = await task.pages();
    const raw = created[0];
    await p.goto('https://creator.douyin.com/creator-micro/content/upload');
    assert.equal(raw.simulateRoute({ url: 'https://creator.douyin.com/web/api/media/publish/now', method: 'POST', resourceType: 'xhr' }), 'abort:blockedbyclient');
    await assert.rejects(task.handOff(), /CHROME_REVIEW_BLOCKED: route_publish/);
  }
  {
    const { context, created } = fakeContext();
    const pages = createChromePages(context);
    const task = await chromeTaskSpace(pages.call)('xhs-blocked');
    const [p] = await task.pages();
    const raw = created[0];
    await p.goto('https://www.zhihu.com/creator');
    assert.equal(raw.simulateRoute({ url: 'https://www.xiaohongshu.com/api/ping', method: 'GET', resourceType: 'image' }), 'abort:blockedbyclient');
    await assert.rejects(task.handOff(), /CHROME_REVIEW_BLOCKED: route_xhs/);
  }
});

test('toutiao /mp/agw/article/publish allows only provably draft-only save=0 payloads and hard-blocks save=1, timer, or unknown payloads', async () => {
  const endpoint = 'https://mp.toutiao.com/mp/agw/article/publish?source=mp&type=article';

  // 1. Positive (draft-only save=0): urlencoded, json, multipart, and query save=0 without timer/publish flags are allowed.
  const multipartDraft = [
    '------BoundaryTT',
    'Content-Disposition: form-data; name="article_type"',
    '',
    '0',
    '------BoundaryTT',
    'Content-Disposition: form-data; name="save"',
    '',
    '0',
    '------BoundaryTT',
    'Content-Disposition: form-data; name="timer_status"',
    '',
    '0',
    '------BoundaryTT--',
  ].join('\r\n');

  for (const [url, opts] of [
    [endpoint, {
      resourceType: 'xhr',
      contentType: 'application/x-www-form-urlencoded;charset=UTF-8',
      postData: 'article_type=0&title=SMOKE&content=%3Cp%3Ehi%3C%2Fp%3E&save=0&timer_status=0&timer_time=&draft_form_data=%7B%22timer_status%22%3A0%2C%22timer_time%22%3A%22%22%7D',
    }],
    [endpoint, {
      resourceType: 'xhr',
      contentType: 'application/json',
      postData: JSON.stringify({ title: 'SMOKE', save: 0, timer_status: 0, draft_form_data: { save: 0, timer_time: null } }),
    }],
    [endpoint, {
      resourceType: 'xhr',
      contentType: 'multipart/form-data; boundary=----BoundaryTT',
      postData: multipartDraft,
    }],
    ['https://mp.toutiao.com/mp/agw/article/publish?source=mp&type=article&save=0', {
      resourceType: 'xhr',
      postData: '',
    }],
  ]) {
    const verdict = classifyRequest(url, 'POST', undefined, opts);
    assert.equal(verdict.allow, true, `expected draft save=0 allowed: ${url}`);
    assert.equal(verdict.latch, false);
  }

  // 2. Negative (publish / scheduled / conflicting / missing / unparsed / foreign host): MUST be hard-blocked & latched
  //    with sanitized diagnostic reason code (no user body or secrets leaked).
  const secretTitle = 'TOP_SECRET_USER_BODY_XYZ987';
  for (const [url, opts, expectedDetail] of [
    [endpoint, {
      resourceType: 'xhr',
      contentType: 'application/x-www-form-urlencoded',
      postData: `title=${secretTitle}&save=1&timer_status=0`,
    }, 'post:article_publish:save_1'],
    [endpoint, {
      resourceType: 'xhr',
      contentType: 'application/json',
      postData: JSON.stringify({ title: secretTitle, save: 1 }),
    }, 'post:article_publish:save_1'],
    [endpoint, {
      resourceType: 'xhr',
      contentType: 'application/x-www-form-urlencoded',
      postData: `title=${secretTitle}&save=0&save=1`,
    }, 'post:article_publish:save_conflict'],
    ['https://mp.toutiao.com/mp/agw/article/publish?source=mp&save=0', {
      resourceType: 'xhr',
      contentType: 'application/x-www-form-urlencoded',
      postData: `title=${secretTitle}&save=1`,
    }, 'post:article_publish:save_conflict'],
    [endpoint, {
      resourceType: 'xhr',
      contentType: 'application/x-www-form-urlencoded',
      postData: `title=${secretTitle}&save=0&timer_status=1&timer_time=1798600000`,
    }, 'post:article_publish:timer_active'],
    [endpoint, {
      resourceType: 'xhr',
      contentType: 'application/x-www-form-urlencoded',
      postData: `title=${secretTitle}&save=0&draft_form_data=${encodeURIComponent(JSON.stringify({ save: 1 }))}`,
    }, 'post:article_publish:save_conflict'],
    [endpoint, {
      resourceType: 'xhr',
      contentType: 'application/x-www-form-urlencoded',
      postData: `title=${secretTitle}&article_type=0`,
    }, 'post:article_publish:save_missing'],
    [endpoint, {
      resourceType: 'xhr',
      postData: '',
    }, 'post:article_publish:save_missing'],
    [endpoint, {
      resourceType: 'xhr',
      contentType: 'application/json',
      postData: `{broken_json_${secretTitle}`,
    }, 'post:article_publish:body_unparsed'],
    ['https://evil.example/mp/agw/article/publish?save=0', {
      resourceType: 'xhr',
      postData: 'save=0',
    }, 'post:article_publish'],
  ]) {
    const verdict = classifyRequest(url, 'POST', undefined, opts);
    assert.equal(verdict.allow, false, `expected dangerous publish request blocked (${expectedDetail})`);
    assert.equal(verdict.latch, true, `expected dangerous publish request latched (${expectedDetail})`);
    assert.equal(verdict.reason, 'route_publish');
    assert.equal(verdict.detail, expectedDetail);
    assert.doesNotMatch(String(verdict.detail || ''), new RegExp(secretTitle));
  }

  // 3. End-to-end route handler: draft autosave (save=0) passes handoff cleanly; save=1 or unknown body latches CHROME_REVIEW_BLOCKED with sanitized detail.
  {
    const { context, created } = fakeContext();
    const pages = createChromePages(context);
    const task = await chromeTaskSpace(pages.call)('toutiao-draft-clean');
    const [p] = await task.pages();
    const raw = created[0];
    await p.goto('https://mp.toutiao.com/profile_v4/graphic/publish');
    assert.equal(
      raw.simulateRoute({
        url: endpoint,
        method: 'POST',
        resourceType: 'xhr',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        postData: 'article_type=0&title=SMOKE&save=0&timer_status=0',
      }),
      'continue'
    );
    await task.handOff();
    assertNoReviewGuard(raw);
  }
  {
    const { context, created } = fakeContext();
    const pages = createChromePages(context);
    const task = await chromeTaskSpace(pages.call)('toutiao-publish-blocked');
    const [p] = await task.pages();
    const raw = created[0];
    await p.goto('https://mp.toutiao.com/profile_v4/graphic/publish');
    assert.equal(
      raw.simulateRoute({
        url: endpoint,
        method: 'POST',
        resourceType: 'xhr',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        postData: `title=${secretTitle}&save=1`,
      }),
      'abort:blockedbyclient'
    );
    await assert.rejects(task.handOff(), /CHROME_REVIEW_BLOCKED: route_publish:post:article_publish:save_1/);
  }
  {
    const { context, created } = fakeContext();
    const pages = createChromePages(context);
    const task = await chromeTaskSpace(pages.call)('toutiao-unknown-blocked');
    const [p] = await task.pages();
    const raw = created[0];
    await p.goto('https://mp.toutiao.com/profile_v4/graphic/publish');
    assert.equal(
      raw.simulateRoute({
        url: endpoint,
        method: 'POST',
        resourceType: 'xhr',
        postData: '',
      }),
      'abort:blockedbyclient'
    );
    await assert.rejects(task.handOff(), /CHROME_REVIEW_BLOCKED: route_publish:post:article_publish:save_missing/);
  }
});

test('CDP DOM.querySelector with pierce:true traverses Shadow DOM and contentDocument iframes for shipinhao cover input', async () => {
  const coverFile = path.join(os.tmpdir(), 'synthetic-cover-3x4.png');

  // Case 1: ShadowRoot DOM.querySelector resolves [data-mavis-bigid="cover"] inside wujie-app shadowRoot.
  {
    const setFilesCalls = [];
    const { context } = fakeContext({
      onCdpSend(method, params) {
        if (method === 'DOM.getDocument') {
          if (params?.depth === -1 && params?.pierce) {
            return {
              root: {
                nodeId: 1,
                nodeType: 9,
                children: [
                  {
                    nodeId: 10,
                    nodeType: 1,
                    localName: 'wujie-app',
                    shadowRoots: [
                      {
                        nodeId: 42,
                        nodeType: 11,
                        children: [
                          {
                            nodeId: 99,
                            nodeType: 1,
                            localName: 'input',
                            attributes: ['type', 'file', 'accept', 'image/*', 'data-mavis-bigid', 'cover'],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            };
          }
          return { root: { nodeId: 1 } };
        }
        if (method === 'DOM.querySelector') {
          // Real Chromium returns 0 on light DOM root for nodes inside shadowRoot.
          if (params?.nodeId === 1) return { nodeId: 0 };
          if (params?.nodeId === 42 && params?.selector === '[data-mavis-bigid="cover"]') return { nodeId: 99 };
          return { nodeId: 0 };
        }
        if (method === 'DOM.setFileInputFiles') {
          setFilesCalls.push(params);
          return {};
        }
      },
    });
    const pages = createChromePages(context);
    const task = await chromeTaskSpace(pages.call)('shipinhao-cdp-shadow');
    const [p] = await task.pages();
    const doc = await p.cdp('DOM.getDocument', { depth: 1, pierce: true });
    const q = await p.cdp('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '[data-mavis-bigid="cover"]', pierce: true });
    assert.equal(q.nodeId, 99);
    await p.cdp('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [coverFile] });
    assert.deepEqual(setFilesCalls, [{ nodeId: 99, files: [coverFile] }]);
    await task.handOff();
  }

  // Case 2: Even when DOM.querySelector on shadowRoot/contentDocument returns 0, pierced tree attribute fallback resolves nodeId.
  {
    const { context } = fakeContext({
      onCdpSend(method, params) {
        if (method === 'DOM.getDocument') {
          if (params?.depth === -1 && params?.pierce) {
            return {
              root: {
                nodeId: 1,
                nodeType: 9,
                children: [
                  {
                    nodeId: 20,
                    nodeType: 1,
                    localName: 'iframe',
                    contentDocument: {
                      nodeId: 55,
                      nodeType: 9,
                      children: [
                        {
                          nodeId: 108,
                          nodeType: 1,
                          localName: 'input',
                          attributes: ['type', 'file', 'data-mavis-bigid', 'cover'],
                        },
                      ],
                    },
                  },
                ],
              },
            };
          }
          return { root: { nodeId: 1 } };
        }
        if (method === 'DOM.querySelector') return { nodeId: 0 };
      },
    });
    const pages = createChromePages(context);
    const task = await chromeTaskSpace(pages.call)('shipinhao-cdp-fallback');
    const [p] = await task.pages();
    const q = await p.cdp('DOM.querySelector', { nodeId: 1, selector: '[data-mavis-bigid="cover"]', pierce: true });
    assert.equal(q.nodeId, 108);
    await assert.rejects(p.cdp('DOM.setFileInputFiles', { nodeId: 108, files: ['relative.png'] }), /CHROME_LOCAL_FILES_REQUIRED/);
    await task.handOff();
  }
});

test('Chrome host lifecycle closes context on all-failed/un-handed-off exit and keeps window open on clean handoff', async () => {
  // 1. All-failed run closes Chrome context in shutdown() to release SingletonLock / lockfile.
  {
    let closeCount = 0;
    const fakeCtx = { close: async () => { closeCount += 1; } };
    const session = createChromeHostSession({
      launch: async () => fakeCtx,
      runSlot: async () => ({ code: 1, handedOff: false, out: 'CHROME_DRIVER_ERROR' }),
    });
    const r = await session.runRequest({ profile: 'p-fail', timeoutMs: 5000 });
    assert.equal(r.code, 1);
    assert.equal(session.hasHandedOffPages(), false);
    assert.equal(session.hasContext(), true);
    const down = await session.shutdown();
    assert.equal(down.closed, true);
    assert.equal(down.hasHandedOffPages, false);
    assert.equal(closeCount, 1);
    assert.equal(session.hasContext(), false);
  }

  // 2. Clean handoff keeps Chrome context open for human review (must NOT close user window).
  {
    let closeCount = 0;
    const fakeCtx = { close: async () => { closeCount += 1; } };
    const session = createChromeHostSession({
      launch: async () => fakeCtx,
      runSlot: async () => ({ code: 0, handedOff: true, out: '' }),
    });
    const r = await session.runRequest({ profile: 'p-ok', timeoutMs: 5000 });
    assert.equal(r.code, 0);
    assert.equal(session.hasHandedOffPages(), true);
    const down = await session.shutdown();
    assert.equal(down.closed, false);
    assert.equal(down.hasHandedOffPages, true);
    assert.equal(closeCount, 0);
    assert.equal(session.hasContext(), true);
  }

  // 3. Mixed multi-slot: failed slot followed by handed-off slot preserves window; two failed slots close context.
  {
    let closeCount = 0;
    const fakeCtx = { close: async () => { closeCount += 1; } };
    let seq = 0;
    const session = createChromeHostSession({
      launch: async () => fakeCtx,
      runSlot: async () => (++seq === 1
        ? { code: 1, handedOff: false, out: 'CHROME_DRIVER_ERROR' }
        : { code: 0, handedOff: true, out: '' }),
    });
    await session.runRequest({ profile: 'p-mixed', timeoutMs: 5000 });
    assert.equal(session.hasHandedOffPages(), false);
    await session.runRequest({ profile: 'p-mixed', timeoutMs: 5000 });
    assert.equal(session.hasHandedOffPages(), true);
    const down = await session.shutdown();
    assert.equal(down.closed, false);
    assert.equal(closeCount, 0);
  }
  {
    let closeCount = 0;
    const fakeCtx = { close: async () => { closeCount += 1; } };
    const session = createChromeHostSession({
      launch: async () => fakeCtx,
      runSlot: async () => ({ code: 0, handedOff: false, out: '' }),
    });
    await session.runRequest({ profile: 'p-no-handoff', timeoutMs: 5000 });
    const down = await session.shutdown();
    assert.equal(down.closed, true);
    assert.equal(closeCount, 1);
  }

  // 4. pages.wasHandedOff() stays false when handoff is rejected (CHROME_REVIEW_BLOCKED), and closeAll() closes owned pages.
  {
    const { context, created } = fakeContext();
    const pages = createChromePages(context);
    const task = await chromeTaskSpace(pages.call)('blocked-handoff-close');
    const [p] = await task.pages();
    await p.goto('https://example.test/compose');
    assert.equal(created[0].simulateRoute({ url: 'https://example.test/api/publish', method: 'POST' }), 'abort:blockedbyclient');
    await assert.rejects(task.handOff(), /CHROME_REVIEW_BLOCKED/);
    assert.equal(pages.wasHandedOff(), false);
    await pages.closeAll();
    assert.equal(created[0].isClosed(), true);
  }

  // 5. createChromeRunner.close() sends shutdown IPC and awaits acknowledgement before disconnecting.
  {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-runner-close-'));
    const dir = path.join(base, 'publish-kit', 'chrome-test-profile');
    const prevLocal = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = base;
    try {
      const sent = [];
      let disconnected = false;
      let unrefed = false;
      const fakeProc = new EventEmitter();
      fakeProc.connected = true;
      fakeProc.disconnect = () => { disconnected = true; fakeProc.connected = false; fakeProc.emit('disconnect'); };
      fakeProc.unref = () => { unrefed = true; };
      fakeProc.send = (msg) => {
        sent.push(msg);
        if (msg?.type === 'shutdown') {
          setImmediate(() => fakeProc.emit('message', { shutdown: true, closed: true, hasHandedOffPages: false }));
        } else {
          setImmediate(() => fakeProc.emit('message', { code: 1, handedOff: false, out: 'CHROME_DRIVER_ERROR' }));
        }
      };
      const runner = createChromeRunner({ profile: dir, mode: 'review', _fork: () => fakeProc });
      const res = await runner.run({ ...slot, args: {} });
      assert.equal(res.code, 1);
      await runner.close();
      assert.equal(sent.some(m => m?.type === 'shutdown'), true);
      assert.equal(disconnected, true);
      assert.equal(unrefed, true);
      await assert.rejects(runner.run({ ...slot, args: {} }), /CHROME_CLOSED/);
    } finally {
      if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocal;
      fs.rmSync(base, { recursive: true, force: true });
    }
  }
});
