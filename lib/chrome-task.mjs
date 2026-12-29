// Driver-side façade. Never pass a browser, context, CDP session, cookies or foreign page handles.
import { randomUUID } from 'node:crypto';

export function chromeTaskSpace(send) {
  const handles = new Map();
  let handedOff = false, task;
  const call = async (id, op, ...args) => {
    if (handedOff) throw new Error('CHROME_HANDED_OFF');
    return send({ id, op, args });
  };
  function handle(id) {
    if (handles.has(id)) return handles.get(id);
    const invoke = (op, ...args) => call(id, op, ...args);
    const evaluate = (frame, fn, args) => {
      if (typeof fn !== 'function') throw new Error('CHROME_CALLBACK_REQUIRED');
      return invoke('evaluate', Function.prototype.toString.call(fn), args, frame);
    };
    const page = {
      label: id, keyboard: {}, mouse: {},
      evaluate: (fn, ...args) => evaluate(null, fn, args),
      frame: selector => ({ evaluate: (fn, ...args) => evaluate(selector, fn, args) }),
      async waitForEvent(name, options) {
        if (name === 'popup') return handle(await invoke('popup', options));
        if (name === 'filechooser') return page.waitForFileChooser(options);
        throw new Error('CHROME_EVENT_UNSUPPORTED');
      },
      async waitForFileChooser(options) {
        const token = await invoke('chooser', options);
        return { setFiles: files => invoke('setFiles', token, files) };
      },
      async waitForResponse(urlPattern, options) {
        const info = await invoke('response', urlPattern, options);
        return { url: () => info.url, status: () => info.status, ok: () => info.ok };
      },
      async acceptDialog() { throw new Error('CHROME_DIALOG_REQUIRES_HUMAN'); },
    };
    for (const op of ['url', 'title', 'goto', 'reload', 'close', 'click', 'fill', 'setInputFiles',
      'waitForSelector', 'screenshot', 'cdp']) page[op] = (...args) => invoke(op, ...args);
    for (const op of ['press', 'type', 'insertText']) page.keyboard[op] = (...args) => invoke('keyboard.' + op, ...args);
    for (const op of ['click', 'move', 'down', 'up']) page.mouse[op] = (...args) => invoke('mouse.' + op, ...args);
    page.page = page;
    handles.set(id, page);
    return page;
  }
  return async name => {
    if (handedOff) throw new Error('CHROME_HANDED_OFF');
    if (task) {
      if (task.name !== name) throw new Error('CHROME_SPACE_ALREADY_OPEN');
      return task;
    }
    const tabs = async () => (await call(null, 'tabs')).map(({ id, url }) => ({ label: id, url, page: handle(id) }));
    task = {
      spaceId: 'chrome-' + randomUUID(), name, ownership: 'agent', tabs,
      pages: async () => (await tabs()).map(t => t.page),
      newPage: async () => handle(await call(null, 'newPage')),
      async adopt(page) {
        if (handedOff || handles.get(page?.label) !== page || !page) throw new Error('CHROME_FOREIGN_PAGE');
        return page;
      },
      async handOff() {
        if (handedOff) return;
        handedOff = true;
        await send({ op: 'handoff' });
        task.ownership = 'user';
      },
    };
    await task.newPage();
    return task;
  };
}
