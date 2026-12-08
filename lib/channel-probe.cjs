// lib/channel-probe.cjs — 双通道实时探针（只探测，不填单、不点击、不提交）
//
// 判据分级：
//   · nav / eval 失败 → 通道整体不可用（verdict: 'FAIL'）
//   · 只有 shot 失败  → 截图降级，DOM 填单仍可用（verdict: 'DEGRADED'，ok: true）
//   · 全通过          → verdict: 'OK'，ok: true

const path = require('path');
const cfg = require('./config.cjs');
const driver = require('./driver.cjs');
const egoDirect = require('./ego-direct.cjs');

const DEFAULT_URL = 'https://example.com';
const DEFAULT_NAV_TIMEOUT = 20000;
const DEFAULT_SHOT_TIMEOUT = 12000;

const shortErr = (e) =>
  String((e && e.message) || e || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);

async function probePage(page, { url = DEFAULT_URL, navTimeoutMs = DEFAULT_NAV_TIMEOUT, shotTimeoutMs = DEFAULT_SHOT_TIMEOUT } = {}) {
  let nav = 'skip';
  let evalRes = 'skip';
  let shot = 'skip';

  try {
    await page.goto(url, { timeout: navTimeoutMs, waitUntil: 'domcontentloaded' });
    nav = 'ok';
  } catch (e) {
    nav = `FAIL(${shortErr(e)})`;
  }

  if (nav === 'ok') {
    try {
      const title = await page.evaluate(() => document.title);
      evalRes = title ? 'ok' : 'FAIL(空 title)';
    } catch (e) {
      evalRes = `FAIL(${shortErr(e)})`;
    }

    let timer = null;
    try {
      const shotP = Promise.resolve(page.screenshot({ timeout: shotTimeoutMs }));
      shotP.catch(() => {});
      await Promise.race([
        shotP,
        new Promise((_, rej) => {
          timer = setTimeout(() => rej(new Error(`screenshot timeout (${shotTimeoutMs}ms)`)), shotTimeoutMs);
        }),
      ]);
      shot = 'ok';
    } catch (e) {
      shot = `FAIL(${shortErr(e)})`;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const usable = nav === 'ok' && String(evalRes).startsWith('ok');
  const verdict = !usable ? 'FAIL' : String(shot).startsWith('ok') ? 'OK' : 'DEGRADED';
  return { ok: usable, nav, eval: evalRes, shot, verdict };
}

async function probeInEgo(opts = {}) {
  const t0 = Date.now();
  const spaceKey = opts.space || 'probe';
  let session = null;
  let res = { ok: false, nav: 'skip', eval: 'skip', shot: 'skip', verdict: 'FAIL' };
  let spaceId = '-';

  try {
    session = await driver.openSession({ platform: 'probe', spaceKey });
    spaceId = String(session.spaceId ?? '-');
    const pages = await driver.getPages(session.ctx);
    const page = pages[0] || (await session.ctx.newPage());
    res = await probePage(page, opts);
  } catch (e) {
    res = { ok: false, nav: `FAIL(${shortErr(e)})`, eval: 'skip', shot: 'skip', verdict: 'FAIL' };
  } finally {
    if (session && session.task && typeof session.task.finish === 'function') {
      await session.task.finish({ keep: [] }).catch(() => {});
    }
  }

  const ms = Date.now() - t0;
  return {
    ...res,
    channel: 'ego',
    spaceId,
    ms,
    line: `CHANNEL_PROBE: nav=${res.nav} eval=${res.eval} shot=${res.shot} spaceId=${spaceId} ms=${ms}`,
  };
}

async function probePlaywright(opts = {}) {
  const t0 = Date.now();
  let chromium;
  try {
    chromium = require('patchright').chromium;
  } catch (e) {
    const ms = Date.now() - t0;
    const nav = `FAIL(${shortErr(e)})`;
    return {
      ok: false,
      channel: 'playwright',
      nav,
      eval: 'skip',
      shot: 'skip',
      verdict: 'FAIL',
      spaceId: '-',
      ms,
      line: `CHANNEL_PROBE: nav=${nav} eval=skip shot=skip spaceId=- ms=${ms}`,
    };
  }

  let browser = null;
  let tab = null;
  let res = { ok: false, nav: 'skip', eval: 'skip', shot: 'skip', verdict: 'FAIL' };
  try {
    browser = await chromium.connectOverCDP(process.env.CDP_URL || cfg.cdpUrl(), { timeout: 10000 });
    const ctx = browser.contexts()[0];
    if (!ctx) throw new Error('CDP 浏览器没有可用上下文');
    tab = await ctx.newPage();
    res = await probePage(tab, opts);
  } catch (e) {
    res = { ok: false, nav: `FAIL(${shortErr(e)})`, eval: 'skip', shot: 'skip', verdict: 'FAIL' };
  } finally {
    if (tab) await tab.close().catch(() => {});
  }

  const ms = Date.now() - t0;
  return {
    ...res,
    channel: 'playwright',
    spaceId: '-',
    ms,
    line: `CHANNEL_PROBE: nav=${res.nav} eval=${res.eval} shot=${res.shot} spaceId=- ms=${ms}`,
  };
}

/**
 * 运行一次通道实时探针（支持 playwright 与 ego 双通道）。
 * @param {Object} [opts]
 * @param {'playwright'|'ego'} [opts.channel]
 * @param {string} [opts.space]
 * @param {string} [opts.url]
 * @param {number} [opts.navTimeoutMs]
 * @param {number} [opts.shotTimeoutMs]
 * @param {number} [opts.timeoutMs]
 */
async function probe(opts = {}) {
  if (driver.runtimeChannel() === 'ego') {
    return probeInEgo(opts);
  }
  const want = opts.channel || driver.configuredChannel();
  if (want === 'ego') {
    const t0 = Date.now();
    try {
      const r = await egoDirect.runEgoScript({
        scriptPath: path.join(cfg.ROOT, 'bin', 'channel-probe.cjs'),
        args: { json: true, space: opts.space || 'probe', url: opts.url || DEFAULT_URL },
        timeoutMs: opts.timeoutMs || 35000,
      });
      const jsonLine = String(r.stdout || '')
        .trim()
        .split(/\r?\n/)
        .reverse()
        .find((l) => l.startsWith('{'));
      if (jsonLine) {
        const parsed = JSON.parse(jsonLine);
        if (!parsed.line) {
          parsed.line = `CHANNEL_PROBE: nav=${parsed.nav} eval=${parsed.eval} shot=${parsed.shot} spaceId=${parsed.spaceId || '-'} ms=${parsed.ms || r.ms}`;
        }
        return parsed;
      }
      const ms = Date.now() - t0;
      const err = shortErr(r.out || `exit ${r.code}`);
      return {
        ok: false,
        channel: 'ego',
        nav: `FAIL(${err})`,
        eval: 'skip',
        shot: 'skip',
        verdict: 'FAIL',
        spaceId: '-',
        ms,
        line: `CHANNEL_PROBE: nav=FAIL(${err}) eval=skip shot=skip spaceId=- ms=${ms}`,
      };
    } catch (e) {
      const ms = Date.now() - t0;
      const err = shortErr(e);
      return {
        ok: false,
        channel: 'ego',
        nav: `FAIL(${err})`,
        eval: 'skip',
        shot: 'skip',
        verdict: 'FAIL',
        spaceId: '-',
        ms,
        line: `CHANNEL_PROBE: nav=FAIL(${err}) eval=skip shot=skip spaceId=- ms=${ms}`,
      };
    }
  }
  return probePlaywright(opts);
}

module.exports = {
  probe,
  probeInEgo,
  probePlaywright,
  probePage,
  DEFAULT_URL,
  DEFAULT_NAV_TIMEOUT,
  DEFAULT_SHOT_TIMEOUT,
};
