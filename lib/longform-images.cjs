// lib/longform-images.cjs — 长文线浏览器通道共用件（图片内联 / 降级贴文 / AI 声明 / 业务字段探测）
//
// 红线：
//   · 绝不点「发布 / 发送 / 发表 / 预览并发布 / 下一步」。
//   · 业务字段（专栏 / 合集 / 领域 / 频道）只探测不选择。

const fs = require('fs');
const path = require('path');
const { pasteHtml } = require('./paste-html.cjs');

/**
 * 把正文里的本地图片（相对路径）内联成 data URI。
 * 外链图（http/https/data/blob）保持不动；不缩放不裁剪不压缩。
 *
 * @param {string} html
 * @param {string|string[]} baseDirs 相对路径的候选基准目录（按顺序尝试）
 * @returns {{html:string, images:Array}}
 */
function inlineLocalImages(html, baseDirs) {
  const images = [];
  const dirs = (Array.isArray(baseDirs) ? baseDirs : [baseDirs]).filter(Boolean);
  const out = String(html || '').replace(
    /(<img\b[^>]*?\bsrc=["'])([^"']+)(["'])/gi,
    (m, a, src, b) => {
      const s = String(src || '').trim();
      if (!s || /^(https?:|data:|blob:)/i.test(s)) return m;
      let rel = s;
      try {
        rel = decodeURIComponent(rel);
      } catch (_) {
        /* 非合法编码时按原样路径解析 */
      }
      let file = '';
      for (const d of dirs) {
        const cand = path.resolve(d, rel);
        if (fs.existsSync(cand)) {
          file = cand;
          break;
        }
      }
      if (!file) {
        images.push({ src: s, ok: false, why: '本地文件不存在（已查：' + dirs.join(' / ') + '）' });
        return m;
      }
      const ext = path.extname(file).toLowerCase();
      const mime =
        ext === '.png' ? 'image/png' :
        ext === '.gif' ? 'image/gif' :
        ext === '.webp' ? 'image/webp' :
        'image/jpeg';
      const b64 = fs.readFileSync(file).toString('base64');
      images.push({ src: s, ok: true, bytes: b64.length, file });
      return a + 'data:' + mime + ';base64,' + b64 + b;
    }
  );
  return { html: out, images };
}

/**
 * 长文正文标准填充流程：内联本地图 → 粘贴 → 回读 → 图没进去就退化成只贴文字。
 *
 * @param {object} page
 * @param {object} o
 * @returns {Promise<{ok:boolean, state:object, images:Array, degraded:boolean}>}
 */
async function pasteLongformBody(page, o = {}) {
  const STEP = o.step || 'body';
  const log = typeof o.log === 'function' ? o.log : (m) => console.log('[' + STEP + '] ' + m);
  const warn = typeof o.warn === 'function' ? o.warn : (m) => console.warn('[' + STEP + '] ⚠ ' + m);
  const html = String(o.html || '');
  const baseDirs = o.baseDirs || [];
  const inlined = inlineLocalImages(html, baseDirs);

  for (const im of inlined.images) {
    if (im.ok) {
      log('正文图内联成 data URI：' + im.src + '（' + Math.round(im.bytes / 1024) + ' KB）');
    } else {
      warn('正文图找不到本地文件：' + im.src + '（' + im.why + '）→ 图可能无法加载');
    }
  }

  const paste = async (h) =>
    pasteHtml(page, o.editorSel, h, {
      expectChars: o.expectChars,
      expectImgs: 0,
      strategies: o.strategies,
      log,
      warn,
    });

  const r = await paste(inlined.html);
  if (!r.ok) {
    throw new Error(
      '正文没粘进去（策略全试过）：\n' +
        (r.tried || []).map((x) => '  · ' + x).join('\n') +
        '\n  当前状态：' + JSON.stringify(r.state) +
        '\n  → 请人工在浏览器窗口里查看编辑器状态'
    );
  }

  const expectImgs = Number(o.expectImgs || 0);
  const st = r.state;
  if (!expectImgs || (st.imgs >= expectImgs && st.imgsLoaded >= expectImgs)) {
    log('正文已粘入：' + st.chars + ' 字，图 ' + st.imgs + ' 张（已加载 ' + st.imgsLoaded + '）');
    return { ok: true, state: st, images: inlined.images, degraded: false };
  }

  // 图没进去 → 退化成只贴文字，避免整篇失败
  const local = inlined.images.filter((i) => i.ok).map((i) => i.file);
  warn(
    '编辑器没收下正文图（图节点 ' + st.imgs + ' / 期望 ' + expectImgs +
      '，已加载 ' + st.imgsLoaded + '）→ 退回只贴文字；请人工补图，本地文件：' +
      (local.join('、') || (inlined.images.length ? inlined.images.map((i) => i.src).join('、') : '（无）'))
  );
  const noImg = inlined.html.replace(/<img\b[^>]*>/gi, '');
  const r2 = await paste(noImg);
  if (!r2.ok) {
    throw new Error(
      '正文没粘进去（退回纯文字粘贴也失败）：\n' +
        (r2.tried || []).map((x) => '  · ' + x).join('\n') +
        '\n  → 请人工在浏览器窗口里查看编辑器状态'
    );
  }
  return { ok: true, state: r2.state, images: inlined.images, degraded: true };
}

/**
 * 找一个可点击的叶子元素（文案精确匹配）→ 返回中心坐标。
 */
function findLeafByText(page, texts) {
  return page
    .evaluate((list) => {
      const els = [
        ...document.querySelectorAll('button'),
        ...document.querySelectorAll('div[role=button]'),
        ...document.querySelectorAll('a'),
        ...document.querySelectorAll('span'),
        ...document.querySelectorAll('li'),
        ...document.querySelectorAll('label'),
        ...document.querySelectorAll('div'),
      ];
      for (const t of list) {
        const hits = els.filter((e) => {
          if (e.children.length > 0) return false;
          if ((e.textContent || '').trim() !== t) return false;
          const r = e.getBoundingClientRect();
          return r.width > 10 && r.height > 5;
        });
        if (!hits.length) continue;
        hits.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return ra.width * ra.height - rb.width * rb.height;
        });
        const r = hits[0].getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: t };
      }
      return null;
    }, texts)
    .catch(() => null);
}

/**
 * 找一个文案完全匹配的元素（允许有子元素）→ 面积最小者。
 */
function findSmallestByText(page, texts) {
  return page
    .evaluate((list) => {
      const els = [
        ...document.querySelectorAll('label'),
        ...document.querySelectorAll('button'),
        ...document.querySelectorAll('a'),
        ...document.querySelectorAll('span'),
        ...document.querySelectorAll('div'),
        ...document.querySelectorAll('li'),
      ];
      for (const t of list) {
        const hits = els.filter((e) => {
          if ((e.textContent || '').trim() !== t) return false;
          const r = e.getBoundingClientRect();
          return r.width > 6 && r.height > 6;
        });
        if (!hits.length) continue;
        hits.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return ra.width * ra.height - rb.width * rb.height;
        });
        const r = hits[0].getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: t };
      }
      return null;
    }, texts)
    .catch(() => null);
}

/**
 * 按文案勾选 AI 声明（兼容原生 input[type=checkbox] 与自绘勾选框）。
 *
 * @param {object} page
 * @param {object} o
 * @param {string[]} [o.texts] 候选文案子串；不给则按 /AI/i 匹配
 * @param {boolean} [o.required] 找不到时是否抛错（默认 false → 跳过并告警）
 * @returns {Promise<{ok:boolean, picked?:string, skipped?:boolean, alreadyChecked?:boolean, why?:string}>}
 */
async function setAiDeclarationByText(page, o = {}) {
  const STEP = o.step || 'declare';
  const log = typeof o.log === 'function' ? o.log : (m) => console.log('[' + STEP + '] ' + m);
  const warn = typeof o.warn === 'function' ? o.warn : (m) => console.warn('[' + STEP + '] ⚠ ' + m);
  const texts = (o.texts || []).map((t) => String(t));

  const hit = await page
    .evaluate((args) => {
      const { texts: txts, useRe } = args;
      const re = useRe ? /AI/i : null;
      const textOk = (t) => {
        t = String(t || '').trim();
        if (!t) return false;
        return txts.length ? txts.some((x) => t.includes(x)) : re.test(t);
      };
      // 1) 原生 checkbox
      for (const b of document.querySelectorAll('input[type=checkbox]')) {
        let txt = '';
        const lab = b.closest('label');
        if (lab) txt = lab.textContent || '';
        if (!txt && b.id) {
          const l2 = document.querySelector('label[for="' + b.id + '"]');
          if (l2) txt = l2.textContent || '';
        }
        if (!txt) {
          const wrap = b.closest('.byte-checkbox, .checkbot-item, label, div');
          if (wrap) txt = wrap.textContent || '';
        }
        if (!textOk(txt)) continue;
        let el = b;
        let r = b.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) {
          let p = b.parentElement;
          while (p) {
            const pr = p.getBoundingClientRect();
            if (pr.width > 6 && pr.height > 6) {
              el = p;
              r = pr;
              break;
            }
            p = p.parentElement;
          }
        }
        const cls = String((el && el.className) || '');
        return {
          checked: !!b.checked || /checked|selected|active/i.test(cls),
          x: r.x + Math.min(r.width / 2, 14),
          y: r.y + r.height / 2,
          text: txt.trim().slice(0, 60),
        };
      }
      // 2) 自绘勾选框
      for (const el of document.querySelectorAll('div, span, label, li')) {
        if (el.children.length > 0) continue;
        const t = (el.textContent || '').trim();
        if (!textOk(t)) continue;
        const cls = String(el.className || '') + ' ' + String((el.parentElement && el.parentElement.className) || '');
        if (!/check|switch|radio/i.test(cls)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 6 || r.height < 6) continue;
        return {
          checked: /checked|selected|active/i.test(cls),
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
          text: t.slice(0, 60),
        };
      }
      return null;
    }, { texts, useRe: !texts.length })
    .catch(() => null);

  if (!hit) {
    const why = '页面上没找到 AI 声明选项（候选文案：' + (texts.join(' / ') || '含 AI 字样') + '）';
    if (o.required) throw new Error('[AI 声明] ' + why + ' —— 请人工勾选后再发布');
    warn(why + ' → 跳过（请人工在页面里勾）');
    return { ok: false, skipped: true, why };
  }
  if (hit.checked) {
    log('AI 声明已经是勾上的状态：「' + hit.text + '」');
    return { ok: true, picked: hit.text, alreadyChecked: true };
  }
  await page.mouse.click(hit.x, hit.y);
  log('AI 声明已勾选：「' + hit.text + '」');
  return { ok: true, picked: hit.text };
}

/**
 * 业务字段探测：找到就报告，绝不替用户选。
 * @returns {Promise<{found:boolean, text?:string}>}
 */
async function detectBusinessField(page, texts) {
  const hit = await findLeafByText(page, texts);
  return hit ? { found: true, text: hit.text } : { found: false };
}

module.exports = {
  inlineLocalImages,
  pasteLongformBody,
  findLeafByText,
  findSmallestByText,
  setAiDeclarationByText,
  detectBusinessField,
};
