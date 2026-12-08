// lib/guard.cjs — 页面交割护栏、物料守卫、遗留页清理与登录 URL 识别
//
// 职责：
//   - fillGuard(page, opts)               检查表单是否已有残留/已交割内容
//   - materialGuard(text, opts)           拦截 undefined / NaN / [object Object] 外溢
//   - closeStalePages(ctxOrTask, pattern) 清理匹配旧标签页，防止草稿复活混入新填单
//   - isLoginUrl(url)                     判断 URL 是否为登录/认证页

/**
 * 交割护栏：检查页面上的文本输入框/富文本编辑器是否已有内容。
 * @param {Object} page
 * @param {Object} [opts]
 * @param {number} [opts.threshold=10] 超过该字符数视为已有内容
 * @param {boolean} [opts.force=false] true 时跳过拦截
 * @param {boolean} [opts.soft=false]  true 时仅告警不抛错（用于台账确认未交割的残留清理场景）
 */
async function fillGuard(page, { threshold = 10, force = false, soft = false } = {}) {
  if (force) {
    console.warn('⚠ [guard] 已用 --force 跳过交割护栏');
    return null;
  }
  const filled = await page
    .evaluate(() =>
      [...document.querySelectorAll('textarea, [contenteditable="true"]')]
        .map((e) => String(e.value || e.textContent || '').trim())
        .filter((s) => s.length > 0)
        .map((s) => s.slice(0, 30))
    )
    .catch(() => []);
  const dirty = filled.filter((s) => s.length > threshold);
  if (dirty.length) {
    if (soft) {
      console.warn(`⚠ [guard] 页面上有残留文字 ${JSON.stringify(dirty)}（将重载清理）`);
      return dirty;
    }
    throw new Error(
      '[交割护栏] 页面上已有内容，疑似已交割或平台恢复了遗留草稿：' +
        JSON.stringify(dirty) +
        '。请人工关闭该页后重跑；确认可弃加 --force。'
    );
  }
  return filled;
}

/**
 * 物料守卫：正文出现 undefined / NaN / [object Object] 时立即中止。
 */
function materialGuard(text, { step = 'guard' } = {}) {
  const s = String(text || '');
  if (/undefined|NaN|\[object Object\]/.test(s)) {
    throw new Error(`[${step}] [物料守卫] 正文含 undefined/NaN/[object Object]，请先修复上游文稿再填单`);
  }
  return text;
}

/**
 * 清理匹配 urlPattern 的遗留页面（兼容 Playwright BrowserContext 与 ego TaskSpace）。
 */
async function closeStalePages(ctxOrTask, urlPattern, step = 'stale') {
  if (!ctxOrTask) return 0;
  const re = urlPattern instanceof RegExp ? urlPattern : new RegExp(String(urlPattern));
  let closed = 0;

  if (typeof ctxOrTask.tabs === 'function') {
    const tabs = await ctxOrTask.tabs().catch(() => []);
    for (const t of tabs || []) {
      if (t && t.url && re.test(String(t.url))) {
        try {
          if (t.page && typeof t.page.close === 'function') {
            await t.page.close();
            closed++;
          }
        } catch {
          /* ignore */
        }
      }
    }
  } else if (typeof ctxOrTask.pages === 'function') {
    const pages = await Promise.resolve(ctxOrTask.pages()).catch(() => []);
    for (const p of pages || []) {
      try {
        const u = String((await Promise.resolve(p.url())) || '');
        if (u && re.test(u) && typeof p.close === 'function') {
          await p.close();
          closed++;
        }
      } catch {
        /* ignore */
      }
    }
  }

  if (closed) {
    console.log(`[${step}] 清理遗留页 ${closed} 个`);
  }
  return closed;
}

/**
 * 判断 URL 是否属于登录 / 认证跳转页。
 */
function isLoginUrl(url) {
  const u = String(url || '').trim();
  if (!u) return false;
  return /(?:^|[./?&#])(login|signin|newlogin|passport|oauth|sso)(?:[./?&#=_-]|$)/i.test(u);
}

module.exports = {
  fillGuard,
  materialGuard,
  closeStalePages,
  isLoginUrl,
};
