// platforms/x-post-browser.mjs — X composer browser form-filler (EgoLite, ZERO API cost)
//
// Grounded strictly in Wave 4P-6 / 4P-6b / 8X-4P live DOM probes:
//   - Target URL: https://x.com/compose/post
//   - Dialog-scoped editor:     [role="dialog"] [data-testid="tweetTextarea_0"] (Draft.js)
//   - Dialog-scoped fileInput:  [role="dialog"] input[data-testid="fileInput"] (unique inside dialog!)
//   - ALT text trigger/modal:   a[data-testid="altTextWrapper"] -> /compose/post/media (2nd aria-modal dialog)
//                               textarea[data-testid="altTextInput"] (never bare textarea; body has hidden Draft.js mirror)
//                               save button[data-testid="endEditingButton"], back button[data-testid="app-bar-back"] (no app-bar-close!)
//   - Reply restriction portal: [role="radiogroup"] under HoverCard outside dialog (5 <label> rows)
//                               selection = input[type="radio"].checked || svg >= 2 || .r-1ck5maq svg (NOT r-b88u0q — bold on ALL 5 rows!)
//   - Poll controls:            createPollButton, addPollChoice, selectPollDays/Hours/Minutes, removePollButton
//   - Schedule (cancel-only!):  [role="dialog"] [data-testid="scheduleOption"] -> /compose/post/schedule -> button[data-testid="app-bar-close"]
//   - Escape pitfall:           NEVER press Escape to close menus (closes the entire composer modal!)
//
// HARD REDLINE (structural):
//   - ZERO click path for tweetButton, tweetButtonInline, Post, 发帖, or scheduledConfirmationPrimaryAction.
//   - Always stops before Publish, verifies button enabled state, logs "存在（未点击）", returns HANDOFF_READY.
//   - Strict LOGIN_REQUIRED detection (zero auto-login, zero password entry, zero CAPTCHA/2FA bypass).
//   - All clicks use clickVerified (zero bare page.mouse.click calls).

import fs from 'node:fs';
import path from 'node:path';
import {
  readArgs,
  log,
  warn,
  openSpaceAuto,
  getPage,
  abs,
  slash,
  sleep,
  shot,
  markSideEffect,
  runDriver,
  createSlotFinisher,
} from '../lib/runtime.mjs';
import * as cfg from '../lib/config.mjs';
import { clickVerified } from '../lib/click.mjs';
import { loadDriverJob, createFieldsReport } from '../lib/driver-contract.mjs';

const STEP = 'x-post-browser';
export const X_COMPOSE_URL = 'https://x.com/compose/post';
export const X_MAX_WEIGHTED_CHARS = 280;

export const X_SELECTORS = Object.freeze({
  dialog: '[role="dialog"]',
  editor: '[role="dialog"] [data-testid="tweetTextarea_0"]',
  fileInput: '[role="dialog"] input[data-testid="fileInput"]',
  attachments: '[role="dialog"] [data-testid="attachments"]',
  altTextWrapper: '[role="dialog"] a[data-testid="altTextWrapper"]',
  altModalDialog: '[role="dialog"][aria-modal="true"]',
  altTextInput: 'textarea[data-testid="altTextInput"]',
  endEditingButton: 'button[data-testid="endEditingButton"]',
  appBarBack: 'button[data-testid="app-bar-back"]',
  replyGroup: '[role="radiogroup"]',
  createPollButton: '[role="dialog"] [data-testid="createPollButton"]',
  addPollChoice: '[role="dialog"] [data-testid="addPollChoice"]',
  selectPollDays: '[role="dialog"] [data-testid="selectPollDays"]',
  selectPollHours: '[role="dialog"] [data-testid="selectPollHours"]',
  selectPollMinutes: '[role="dialog"] [data-testid="selectPollMinutes"]',
  removePollButton: '[role="dialog"] [data-testid="removePollButton"]',
  scheduleOption: '[role="dialog"] [data-testid="scheduleOption"]',
  appBarClose: '[data-testid="app-bar-close"]',
  confirmationSheet: '[data-testid="confirmationSheetDialog"]',
  confirmationCancel: '[data-testid="confirmationSheetCancel"]',
  // Read-only inspection selectors (ZERO click path anywhere in this module!)
  tweetButton: '[role="dialog"] [data-testid="tweetButton"]',
  tweetButtonInline: '[data-testid="tweetButtonInline"]',
});

export const X_REPLY_OPTION_LABELS = Object.freeze({
  everyone: '每个人',
  following: '你关注的账号',
  following_and_their_following: '你关注的账号及其关注的账号',
  verified: '认证账号',
  mentionedUsers: '只有你提及的账号',
  mentioned: '只有你提及的账号',
  subscribers: '认证账号',
  mutual: '你关注的账号及其关注的账号',
});

export function getReplyPillMatchers(replySettings, targetLabel = '') {
  const key = String(replySettings || '');
  const includeByKey = {
    everyone: ['每个人', '所有人', 'everyone'],
    following: ['你关注的账号', 'accounts you follow', 'people you follow'],
    following_and_their_following: ['你关注的账号及其关注的账号', 'accounts they follow', 'people they follow'],
    mutual: ['你关注的账号及其关注的账号', 'accounts they follow', 'people they follow'],
    verified: ['认证账号', 'verified accounts', 'verified'],
    subscribers: ['订阅', '认证账号', 'subscribers', 'verified accounts'],
    mentionedUsers: ['只有你提及的账号', '提及', 'only accounts you mention', 'accounts you mention', 'mentioned'],
    mentioned: ['只有你提及的账号', '提及', 'only accounts you mention', 'accounts you mention', 'mentioned'],
  };
  const excludeByKey = {
    following: ['及其关注的账号', 'they follow'],
    verified: ['订阅', 'subscribers'],
  };
  const include = includeByKey[key] || (targetLabel ? [String(targetLabel).toLowerCase()] : []);
  const exclude = excludeByKey[key] || [];
  return { include, exclude };
}

/**
 * X official-style CJK×2 weighted character counter (never truncates).
 * Wide/CJK/fullwidth/emoji code points count as 2; ASCII/Latin count as 1.
 */
export function countXWeightedChars(text) {
  let weight = 0;
  for (const ch of String(text || '')) {
    const cp = ch.codePointAt(0) ?? 0;
    const isWide =
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x20000 && cp <= 0x3ffff) ||
      cp >= 0x1f000;
    weight += isWide ? 2 : 1;
  }
  return weight;
}

export function assertXCharLimit(text) {
  const s = String(text || '');
  const weight = countXWeightedChars(s);
  if (weight > X_MAX_WEIGHTED_CHARS) {
    throw new Error(
      `X_CHAR_LIMIT_EXCEEDED: weighted length ${weight} > ${X_MAX_WEIGHTED_CHARS} (CJK counts x2; never truncated)`
    );
  }
  return weight;
}

function normalizePollDuration(durationMinutes) {
  const total = Math.max(5, Math.min(10080, Number(durationMinutes || 1440)));
  const days = Math.floor(total / 1440);
  const rem = total - days * 1440;
  const hours = Math.floor(rem / 60);
  const minutes = rem - hours * 60;
  return { days: Math.min(7, days), hours: Math.min(23, hours), minutes: Math.min(59, minutes) };
}

function buildDiagPayload(probe = {}) {
  return {
    url: String(probe.url || ''),
    title: String(probe.title || '').slice(0, 120),
    readyState: String(probe.readyState || ''),
    hasDialog: Boolean(probe.hasDialog),
    hasLoginForm: Boolean(probe.hasLoginForm),
    textSnippet: String(probe.textSnippet || '').replace(/\s+/g, ' ').trim().slice(0, 160),
  };
}

/**
 * Wait for X composer hydration while distinguishing genuine login walls from transient SPA loading.
 * - Immediately returns { state: 'ready', url, title } as soon as tweetTextarea_0 mounts (0ms overhead).
 * - Immediately throws LOGIN_REQUIRED on /i/flow/login, /login, or /account/access redirect.
 * - Throws LOGIN_REQUIRED if a visible login form persists continuously past loginSettleMs (3s default).
 * - Throws COMPOSER_NOT_FOUND with structured diag JSON on timeout when neither composer nor login wall appeared.
 */
export async function waitForXComposerOrLogin(
  probeFn,
  {
    timeoutMs = 15000,
    pollMs = 500,
    loginSettleMs = 3000,
    now = () => Date.now(),
    delayFn = sleep,
  } = {}
) {
  const t0 = now();
  let loginFormSince = null;
  let lastProbe = { url: X_COMPOSE_URL, title: '', readyState: '', hasDialog: false, hasLoginForm: false, textSnippet: '' };

  while (true) {
    let probe = null;
    try {
      probe = await probeFn();
    } catch (e) {
      probe = {
        ...lastProbe,
        hasEditor: false,
        loginUrl: false,
        hasLoginForm: false,
        textSnippet: `probe_error:${String(e?.message || e)}`.slice(0, 160),
      };
    }
    if (probe && typeof probe === 'object') lastProbe = probe;

    if (lastProbe.loginUrl) {
      const diag = buildDiagPayload(lastProbe);
      throw new Error(
        `LOGIN_REQUIRED: X 未登录或已跳转至登录/验证页（url=${diag.url || 'login'}, title=${JSON.stringify(diag.title)}, diag=${JSON.stringify(diag)}）。请在 EgoLite 窗口手动登录后重试，本脚本绝不自动登录或绕过验证。`
      );
    }

    if (lastProbe.hasEditor) {
      return { state: 'ready', url: String(lastProbe.url || X_COMPOSE_URL), title: String(lastProbe.title || '') };
    }

    if (lastProbe.hasLoginForm) {
      if (loginFormSince === null) loginFormSince = now();
      if (now() - loginFormSince >= loginSettleMs) {
        const diag = buildDiagPayload(lastProbe);
        throw new Error(
          `LOGIN_REQUIRED: X 页面持续显示登录表单（url=${diag.url || X_COMPOSE_URL}, title=${JSON.stringify(diag.title)}, diag=${JSON.stringify(diag)}）。请在 EgoLite 窗口手动登录后重试，本脚本绝不自动登录或绕过验证。`
        );
      }
    } else {
      loginFormSince = null;
    }

    const elapsed = now() - t0;
    if (elapsed >= timeoutMs) {
      const diag = buildDiagPayload(lastProbe);
      throw new Error(
        `COMPOSER_NOT_FOUND: 等待 ${timeoutMs}ms 后仍未在 ${diag.url || X_COMPOSE_URL} 见到 X composer 编辑器（title=${JSON.stringify(diag.title)}, diag=${JSON.stringify(diag)}）`
      );
    }
    await delayFn(Math.min(pollMs, Math.max(50, timeoutMs - elapsed)));
  }
}

/**
 * Wait for X media attachment preview (and optional altTextWrapper) + tweetButton return after setInputFiles.
 * Polls every 300ms up to 6s with immediate early exit once ready (Wave 8X-fix2).
 */
export async function waitForXMediaReady(
  probeFn,
  {
    timeoutMs = 6000,
    pollMs = 300,
    requireAltWrapper = false,
    now = () => Date.now(),
    delayFn = sleep,
  } = {}
) {
  const t0 = now();
  let last = { hasAttachments: false, hasAltWrapper: false, btnPresent: false, btnEnabled: false };
  while (true) {
    try {
      const st = await probeFn();
      if (st && typeof st === 'object') last = st;
    } catch {
      /* keep polling until timeout */
    }
    const ready =
      last.hasAttachments &&
      last.btnPresent &&
      last.btnEnabled === true &&
      (!requireAltWrapper || last.hasAltWrapper);
    if (ready) {
      return { ok: true, ...last };
    }
    const elapsed = now() - t0;
    if (elapsed >= timeoutMs) {
      return { ok: false, ...last };
    }
    await delayFn(Math.min(pollMs, Math.max(50, timeoutMs - elapsed)));
  }
}

/**
 * Pure React-safe finalize helper using the REAL createSlotFinisher from lib/runtime.mjs.
 * NOTE: createSlotFinisher() returns the callable finish function directly (NOT { finish() }).
 */
export function finalizeXBrowserSlot({
  job = null,
  fieldsReport = null,
  fillRes = {},
  spaceId = '',
  spaceName = '',
  endpoint = 'handoff',
} = {}) {
  if (fieldsReport) {
    for (const item of fillRes.applied || []) {
      fieldsReport.applied(item.field, job?.field_sources?.[item.field] || 'job', item.value, item.readback);
    }
    for (const item of fillRes.unverified || []) {
      fieldsReport.unverified(item.field, job?.field_sources?.[item.field] || 'job', '', item.reason);
    }
    for (const field of fillRes.skipped || []) {
      fieldsReport.skippedUnset(field, 'unset');
    }
  }
  const finish = createSlotFinisher({
    job,
    fieldsReport,
    expectedFields: ['body', 'images', 'video', 'alt_texts', 'reply_settings', 'poll', 'schedule_at'],
    spaceId,
    spaceName,
    endpoint,
  });
  return finish('ready', fillRes, true);
}

/**
 * Pure, fake-DOM-testable X composer form-filler.
 * Strictly stops before Publish — structurally contains ZERO click paths for
 * tweetButton, tweetButtonInline, Post, 发帖, or scheduledConfirmationPrimaryAction.
 */
export async function fillXComposer(page, opts = {}) {
  const body = String(opts.body ?? '');
  const images = Array.isArray(opts.images) ? opts.images.filter(Boolean) : [];
  const video = opts.video ? String(opts.video) : '';
  const altTexts = Array.isArray(opts.altTexts) ? opts.altTexts : [];
  const replySettings = opts.replySettings ? String(opts.replySettings).trim() : '';
  const poll = opts.poll && typeof opts.poll === 'object' ? opts.poll : null;
  const verifyScheduleCancelOnly = Boolean(opts.verifyScheduleCancelOnly || opts.scheduleAt);
  const delayFn = typeof opts.delayFn === 'function' ? opts.delayFn : sleep;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const logger = typeof opts.logger === 'function' ? opts.logger : (msg) => log(STEP, msg);

  // 1. Wait for SPA composer hydration while accurately detecting genuine LOGIN_REQUIRED walls
  await waitForXComposerOrLogin(
    () =>
      page.evaluate(() => {
        const url = String(location.href || '');
        const title = String(document.title || '');
        const readyState = String(document.readyState || '');
        const loginUrl = /\/i\/flow\/login|\/login\b|\/account\/access/i.test(url);
        const hasDialog = !!document.querySelector('[role="dialog"]');
        const hasEditor = !!(
          document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]') ||
          document.querySelector('[data-testid="tweetTextarea_0"]')
        );
        const hasPw = !!document.querySelector('input[type="password"]');
        const hasUsername = !!document.querySelector('input[autocomplete="username"]');
        const hasLoginBtn = !!document.querySelector('[data-testid="loginButton"]');
        const hasLoginLink = !!document.querySelector('a[href="/login"]');
        const hasLoginForm = !hasEditor && (hasPw || hasUsername || hasLoginBtn || hasLoginLink);
        const textSnippet = String(document.body?.innerText || document.body?.textContent || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 160);
        return { url, title, readyState, hasDialog, hasEditor, loginUrl, hasLoginForm, textSnippet };
      }),
    {
      timeoutMs: opts.timeoutMs ?? 15000,
      pollMs: opts.pollMs ?? 500,
      loginSettleMs: opts.loginSettleMs ?? 3000,
      now: nowFn,
      delayFn,
    }
  );

  // 2. X CJK×2 280 weighted char validation (explicit error, zero silent truncation)
  const weightedLen = assertXCharLimit(body);
  if (images.length > 4) {
    throw new Error(`X_MEDIA_LIMIT_EXCEEDED: max 4 images (got ${images.length})`);
  }
  if (images.length > 0 && video) {
    throw new Error('X_MEDIA_CONFLICT: cannot attach both images and video in a single X post');
  }

  const applied = [];
  const unverified = [];
  const skipped = [];

  // 3. Draft.js text fill into dialog-scoped editor
  if (body.length > 0) {
    const editorClick = await clickVerified(page, {
      locate: async () =>
        page.evaluate(() => {
          const el = document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        }),
      want: { attr: { 'data-testid': 'tweetTextarea_0' } },
      label: '聚焦 X 编辑器',
      fallback: {
        dom: async () =>
          page.evaluate(() => {
            const el = document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]');
            if (el) el.focus();
          }),
      },
    });
    if (!editorClick.ok) {
      throw new Error(`X_EDITOR_FOCUS_FAILED: ${editorClick.why || 'editor_not_clickable'}`);
    }
    if (page.keyboard && typeof page.keyboard.insertText === 'function') {
      await page.keyboard.insertText(body);
    } else {
      await page.evaluate((text) => {
        const el = document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]');
        if (!el) return false;
        el.textContent = text;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      }, body);
    }
    const readback = await page.evaluate(() => {
      const el = document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]');
      return el ? String(el.textContent || el.innerText || '').trim() : '';
    });
    if (readback && readback.includes(body.trim().slice(0, 12))) {
      applied.push({ field: 'body', value: weightedLen, readback: `${readback.length} chars` });
      logger(`正文已填 ✓（加权 ${weightedLen}/${X_MAX_WEIGHTED_CHARS}）`);
    } else {
      unverified.push({ field: 'body', reason: 'editor_readback_mismatch' });
      logger('正文回读未确认（editor_readback_mismatch）');
    }
  } else {
    skipped.push('body');
  }

  // 4. Optional media upload (dialog-scoped fileInput avoids duplicate page-level twin!)
  const mediaFiles = video ? [video] : images;
  if (mediaFiles.length > 0) {
    const fileInputExists = await page.evaluate(
      () => !!document.querySelector('[role="dialog"] input[data-testid="fileInput"]')
    );
    if (!fileInputExists) {
      unverified.push({ field: video ? 'video' : 'images', reason: 'dialog_file_input_missing' });
      logger(`媒体附加未确认（dialog_file_input_missing）`);
    } else if (typeof page.setInputFiles === 'function') {
      await page.setInputFiles(`css=${X_SELECTORS.fileInput}`, mediaFiles.map(slash));
      // Settle wait up to 6s (300ms poll) for attachments preview, optional altTextWrapper, and tweetButton return
      const wantAlt = altTexts.length > 0 && Boolean(altTexts[0]);
      const mediaRes = await waitForXMediaReady(
        () =>
          page.evaluate(() => {
            const btn =
              document.querySelector('[role="dialog"] [data-testid="tweetButton"]') ||
              document.querySelector('[data-testid="tweetButtonInline"]');
            const disabled = btn
              ? Boolean(btn.disabled || btn.getAttribute?.('aria-disabled') === 'true')
              : true;
            return {
              hasAttachments: !!document.querySelector('[role="dialog"] [data-testid="attachments"]'),
              hasAltWrapper: !!document.querySelector('[role="dialog"] a[data-testid="altTextWrapper"]'),
              btnPresent: !!btn,
              btnEnabled: !disabled,
            };
          }),
        { timeoutMs: opts.mediaTimeoutMs ?? 6000, pollMs: 300, requireAltWrapper: wantAlt, now: nowFn, delayFn }
      );
      if (mediaRes.hasAttachments && mediaRes.btnPresent && mediaRes.btnEnabled) {
        applied.push({ field: video ? 'video' : 'images', value: mediaFiles.length, readback: 'attachments_ready' });
        logger(`媒体已附加 ✓（${mediaFiles.length} 个文件，dialog-scoped fileInput，altWrapper=${mediaRes.hasAltWrapper}，btnEnabled=true）`);
      } else {
        unverified.push({ field: video ? 'video' : 'images', reason: 'attachments_or_button_timeout' });
        logger(`媒体附加未确认（attachments_or_button_timeout，hasAttachments=${mediaRes.hasAttachments}，btnEnabled=${mediaRes.btnEnabled}）`);
      }

      // Optional ALT text via a[data-testid="altTextWrapper"] -> /compose/post/media (aria-modal overlay)
      // Always exits ALT modal in finally (Save -> fallback app-bar-back; NO app-bar-close, NEVER Escape!).
      if (wantAlt) {
        const targetAlt = String(altTexts[0]);
        const altClick = await clickVerified(page, {
          locate: async () =>
            page.evaluate(() => {
              const el = document.querySelector('[role="dialog"] a[data-testid="altTextWrapper"]');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { x: r.x, y: r.y, width: r.width, height: r.height };
            }),
          want: { attr: { 'data-testid': 'altTextWrapper' } },
          label: '打开 ALT 描述',
        });
        if (altClick.ok) {
          let altSaved = false;
          let altOk = false;
          let altReason = '';
          let modalExited = true;
          const altTimeoutMs = opts.altTimeoutMs ?? 4500;
          try {
            // Async poll (150ms) for visible textarea[data-testid="altTextInput"] (never bare textarea!)
            let altInputRect = null;
            const altStart = nowFn();
            while (nowFn() - altStart <= altTimeoutMs) {
              altInputRect = await page.evaluate(() => {
                const modal = document.querySelector('[role="dialog"][aria-modal="true"]');
                const root = modal || document;
                const ta = root.querySelector('textarea[data-testid="altTextInput"]');
                if (!ta) return null;
                if (ta.getAttribute?.('aria-hidden') === 'true') return null;
                const r = ta.getBoundingClientRect();
                return r && r.width > 0 && r.height > 0 ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
              });
              if (altInputRect) break;
              await delayFn(150);
            }
            if (!altInputRect) {
              altReason = 'alt_textarea_missing';
            } else {
              await clickVerified(page, {
                locate: async () =>
                  page.evaluate(() => {
                    const modal = document.querySelector('[role="dialog"][aria-modal="true"]');
                    const root = modal || document;
                    const ta = root.querySelector('textarea[data-testid="altTextInput"]');
                    if (!ta) return null;
                    const r = ta.getBoundingClientRect();
                    return { x: r.x, y: r.y, width: r.width, height: r.height };
                  }),
                want: { attr: { 'data-testid': 'altTextInput' } },
                label: '聚焦 ALT 输入框',
                fallback: {
                  dom: async () =>
                    page.evaluate(() => {
                      const modal = document.querySelector('[role="dialog"][aria-modal="true"]');
                      const root = modal || document;
                      const ta = root.querySelector('textarea[data-testid="altTextInput"]');
                      if (ta && typeof ta.focus === 'function') ta.focus();
                    }),
                },
              }).catch(() => {});

              if (page.keyboard && typeof page.keyboard.insertText === 'function') {
                await page.keyboard.insertText(targetAlt);
              }
              const altSet = await page.evaluate((txt) => {
                const modal = document.querySelector('[role="dialog"][aria-modal="true"]');
                const root = modal || document;
                const ta = root.querySelector('textarea[data-testid="altTextInput"]');
                if (!ta) return { ok: false, reason: 'alt_textarea_missing' };
                if (String(ta.value || '') === txt) return { ok: true, reason: 'insert_text_ok' };
                const proto =
                  typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement.prototype : null;
                const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
                if (ta._valueTracker && typeof ta._valueTracker.setValue === 'function') {
                  ta._valueTracker.setValue(String(ta.value ?? ''));
                }
                if (setter) setter.call(ta, txt);
                else ta.value = txt;
                ta.dispatchEvent(new Event('input', { bubbles: true }));
                ta.dispatchEvent(new Event('change', { bubbles: true }));
                return { ok: String(ta.value || '') === txt, reason: 'native_setter_ok' };
              }, targetAlt);

              if (!altSet?.ok) {
                altReason = altSet?.reason || 'alt_readback_mismatch';
              } else {
                const saveClick = await clickVerified(page, {
                  locate: async () =>
                    page.evaluate(() => {
                      const byId = document.querySelector('button[data-testid="endEditingButton"]') ||
                        document.querySelector('[data-testid="endEditingButton"]');
                      if (!byId) return null;
                      const r = byId.getBoundingClientRect();
                      return r && r.width > 0 && r.height > 0 ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
                    }),
                  want: { attr: { 'data-testid': 'endEditingButton' } },
                  label: '保存 ALT 描述',
                }).catch(() => ({ ok: false }));
                altSaved = Boolean(saveClick.ok);
                if (altSaved) {
                  altOk = true;
                } else {
                  altReason = 'alt_save_button_failed';
                }
              }
            }
          } finally {
            // Unconditionally exit ALT modal before continuing so reply_settings / schedule_at never cascade "no coords"!
            const checkAltOpen = async () =>
              page.evaluate(() => {
                const href = String(location.href || '');
                const modal = document.querySelector('[role="dialog"][aria-modal="true"]');
                const hasSave = !!(
                  document.querySelector('button[data-testid="endEditingButton"]') ||
                  document.querySelector('[data-testid="endEditingButton"]')
                );
                const hasBack = !!(
                  document.querySelector('button[data-testid="app-bar-back"]') ||
                  document.querySelector('[data-testid="app-bar-back"]')
                );
                return {
                  inMediaRoute: /\/compose\/post\/media/i.test(href),
                  hasAltModal: Boolean(modal && (hasSave || hasBack || /\/compose\/post\/media/i.test(href))),
                  hasBack,
                };
              }).catch(() => ({ inMediaRoute: false, hasAltModal: false, hasBack: false }));

            let st = await checkAltOpen();
            if (st.inMediaRoute || st.hasAltModal) {
              // Wait briefly after Save click in case pushState transition is already in flight
              if (altSaved) {
                const waitSaveStart = nowFn();
                while (nowFn() - waitSaveStart < 1200) {
                  await delayFn(150);
                  st = await checkAltOpen();
                  if (!st.inMediaRoute && !st.hasAltModal) break;
                }
              }
              if ((st.inMediaRoute || st.hasAltModal) && st.hasBack) {
                await clickVerified(page, {
                  locate: async () =>
                    page.evaluate(() => {
                      const el =
                        document.querySelector('button[data-testid="app-bar-back"]') ||
                        document.querySelector('[data-testid="app-bar-back"]');
                      if (!el) return null;
                      const r = el.getBoundingClientRect();
                      return r && r.width > 0 && r.height > 0 ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
                    }),
                  want: { attr: { 'data-testid': 'app-bar-back' } },
                  label: '退出 ALT 弹层（app-bar-back，严禁 Escape）',
                }).catch(() => {});
              }
              const exitStart = nowFn();
              while (nowFn() - exitStart <= 2500) {
                st = await checkAltOpen();
                if (!st.inMediaRoute && !st.hasAltModal) break;
                await delayFn(150);
              }
            }
            modalExited = !st.inMediaRoute && !st.hasAltModal;
          }

          if (altOk && modalExited) {
            const altReadback = await page
              .evaluate((txt) => {
                const wrap = document.querySelector('[role="dialog"] a[data-testid="altTextWrapper"]');
                const wrapTxt = String(wrap?.textContent || '');
                const labeled = document.querySelector('[role="dialog"] [data-testid="attachments"] [aria-label]');
                const ariaTxt = String(labeled?.getAttribute?.('aria-label') || '');
                return wrapTxt.includes(txt) || ariaTxt.includes(txt) ? 'alt_readback_ok' : 'alt_saved';
              }, targetAlt)
              .catch(() => 'alt_saved');
            applied.push({ field: 'alt_texts', value: altTexts.length, readback: altReadback });
            logger(`alt_texts ALT 描述已填 ✓（${targetAlt.length} 字，readback=${altReadback}，modalExited=true）`);
          } else {
            const reason = altReason || (!modalExited ? 'alt_modal_exit_timeout' : 'alt_save_unverified');
            unverified.push({ field: 'alt_texts', reason });
            logger(`alt_texts ALT 描述未确认（${reason}，modalExited=${modalExited}）`);
          }
        } else {
          const reason = altClick.why || 'alt_wrapper_not_found';
          unverified.push({ field: 'alt_texts', reason });
          logger(`alt_texts ALT 描述未确认（${reason}，modalExited=true）`);
        }
      } else {
        skipped.push('alt_texts');
      }
    } else {
      unverified.push({ field: video ? 'video' : 'images', reason: 'setInputFiles_unavailable' });
      logger('媒体附加未确认（setInputFiles_unavailable）');
    }
  } else {
    skipped.push('images', 'video');
    if (!altTexts.length) skipped.push('alt_texts');
  }

  // 5. Optional reply restriction (HoverCard [role="radiogroup"] portal outside dialog; close via click-outside, NEVER Escape!)
  if (replySettings) {
    const targetLabel = X_REPLY_OPTION_LABELS[replySettings] || replySettings;
    const pillClick = await clickVerified(page, {
      locate: async () =>
        page.evaluate(() => {
          const btns = [...document.querySelectorAll('[role="dialog"] button')];
          const el = btns.find((b) => {
            if (b.getAttribute?.('data-testid') === 'reply') return false;
            const aria = String(b.getAttribute?.('aria-label') || '');
            const txt = String(b.textContent || '');
            return /可以回复|can reply|Everyone/i.test(aria) || /可以回复|can reply|Everyone/i.test(txt);
          });
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return r && r.width > 0 && r.height > 0 ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
        }),
      want: { texts: ['可以回复', 'can reply', 'Everyone'], contains: true },
      label: '打开回复限制菜单',
    });
    if (pillClick.ok) {
      // Poll document-wide up to 3s (150ms interval) for HoverCard [role="radiogroup"] labels (>= 2)
      let rgReady = false;
      const rgStart = nowFn();
      const rgTimeoutMs = opts.replyTimeoutMs ?? 3000;
      while (nowFn() - rgStart <= rgTimeoutMs) {
        const rgCount = await page.evaluate(() => {
          const labels = [...document.querySelectorAll('[role="radiogroup"] label')];
          return labels.filter((el) => {
            const r = el.getBoundingClientRect();
            return r && r.width > 0 && r.height > 0;
          }).length;
        });
        if (rgCount >= 2) {
          rgReady = true;
          break;
        }
        await delayFn(150);
      }

      const optClick = rgReady
        ? await clickVerified(page, {
            locate: async () =>
              page.evaluate((lbl) => {
                const labels = [...document.querySelectorAll('[role="radiogroup"] label')];
                const el = labels.find((x) => (x.textContent || '').trim().includes(lbl));
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return r && r.width > 0 && r.height > 0 ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
              }, targetLabel),
            want: { texts: [targetLabel], contains: true },
            label: `选择回复限制: ${targetLabel}`,
          })
        : { ok: false, why: 'radiogroup_mount_timeout' };

      // NOTE (Wave 8X-4P / 8X-5):
      // - r-b88u0q is bold on ALL 5 rows — NEVER use it as selection proof!
      // - Selection commit may take 150-500ms OR clicking may auto-close the HoverCard and update the trigger pill.
      let verified = false;
      let verifyMode = '';
      let lastDiag = { rgStillOpen: false, pillText: '', pillAriaLabel: '', checkedLabels: [] };
      if (optClick.ok) {
        const matchers = getReplyPillMatchers(replySettings, targetLabel);
        const verifyStart = nowFn();
        const verifyTimeoutMs = opts.replyVerifyTimeoutMs ?? 2000;
        while (true) {
          const st = await page.evaluate(
            ({ lbl, include, exclude }) => {
              const allLabels = [...document.querySelectorAll('[role="radiogroup"] label')];
              const visLabels = allLabels.filter((el) => {
                const r = el.getBoundingClientRect();
                return r && r.width > 0 && r.height > 0;
              });
              const checkedLabels = [];
              let targetChecked = false;
              for (const el of visLabels) {
                const txt = String(el.textContent || '').trim();
                const radio = el.querySelector('input[type="radio"]');
                const radioChecked = Boolean(radio && radio.checked === true);
                const hasTwoSvgs = el.querySelectorAll('svg').length >= 2;
                const hasCheckSvg = !!el.querySelector('.r-1ck5maq svg');
                const isSel = radioChecked || hasTwoSvgs || hasCheckSvg;
                if (isSel) checkedLabels.push(txt.slice(0, 40));
                if (isSel && txt.includes(lbl)) targetChecked = true;
              }

              const btns = [...document.querySelectorAll('[role="dialog"] button')];
              const pill = btns.find((b) => {
                const tid = b.getAttribute?.('data-testid') || '';
                if (tid === 'reply' || tid === 'tweetButton' || tid === 'tweetButtonInline') return false;
                const aria = String(b.getAttribute?.('aria-label') || '');
                const txt = String(b.textContent || '');
                return /可以回复|can reply|Everyone|reply/i.test(aria) || /可以回复|can reply|Everyone|reply/i.test(txt);
              });
              const pillText = String(pill?.textContent || '').trim().slice(0, 80);
              const pillAriaLabel = String(pill?.getAttribute?.('aria-label') || '').trim().slice(0, 80);
              const hay = `${pillText} ${pillAriaLabel}`.toLowerCase();
              const pillMatches =
                visLabels.length === 0 &&
                include.length > 0 &&
                include.some((p) => hay.includes(String(p).toLowerCase())) &&
                !exclude.some((p) => hay.includes(String(p).toLowerCase()));

              return {
                rgStillOpen: visLabels.length > 0,
                targetChecked,
                pillMatches,
                pillText,
                pillAriaLabel,
                checkedLabels,
              };
            },
            { lbl: targetLabel, include: matchers.include, exclude: matchers.exclude }
          );

          lastDiag = {
            rgStillOpen: Boolean(st?.rgStillOpen),
            pillText: String(st?.pillText || ''),
            pillAriaLabel: String(st?.pillAriaLabel || ''),
            checkedLabels: Array.isArray(st?.checkedLabels) ? st.checkedLabels : [],
          };

          if (st?.targetChecked) {
            verified = true;
            verifyMode = 'radiogroup_checked';
            break;
          }
          if (st?.pillMatches) {
            verified = true;
            verifyMode = 'pill_autoclosed';
            break;
          }
          if (nowFn() - verifyStart >= verifyTimeoutMs) break;
          await delayFn(150);
        }
      }

      // Close portal menu ONLY if [role="radiogroup"] is still open — NEVER press Escape!
      if (lastDiag.rgStillOpen) {
        await clickVerified(page, {
          locate: async () =>
            page.evaluate(() => {
              const el = document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { x: r.x, y: r.y, width: r.width, height: r.height };
            }),
          want: { attr: { 'data-testid': 'tweetTextarea_0' } },
          label: '点击编辑器关闭回复限制菜单',
        }).catch(() => {});

        const closeStart = nowFn();
        while (nowFn() - closeStart <= 1500) {
          const left = await page.evaluate(() => document.querySelectorAll('[role="radiogroup"] label').length).catch(() => 0);
          if (left === 0) break;
          await delayFn(150);
        }
      }

      if (verified) {
        applied.push({ field: 'reply_settings', value: replySettings, readback: `${targetLabel}:${verifyMode}` });
        logger(`reply_settings 回复限制已设 ✓（${targetLabel}，mode=${verifyMode}）`);
      } else {
        const diagJson = JSON.stringify(lastDiag);
        const reason = !rgReady
          ? 'radiogroup_mount_timeout'
          : !optClick.ok
            ? `reply_option_not_clicked:${optClick.why || targetLabel}`
            : `reply_option_not_verified:${targetLabel} diag=${diagJson}`;
        unverified.push({ field: 'reply_settings', reason, diag: lastDiag });
        logger(`reply_settings 回复限制未确认（${reason}）`);
      }
    } else {
      const reason = pillClick.why || 'reply_pill_not_found';
      unverified.push({ field: 'reply_settings', reason });
      logger(`reply_settings 回复限制未确认（${reason}）`);
    }
  } else {
    skipped.push('reply_settings');
  }

  // 6. Optional poll (React native prototype setter + bubbling input/change so tweetButton enables!)
  if (poll && Array.isArray(poll.options) && poll.options.length >= 2) {
    let pollOpened = false;
    try {
      const openPoll = await clickVerified(page, {
        locate: async () =>
          page.evaluate(() => {
            const el = document.querySelector('[role="dialog"] [data-testid="createPollButton"]');
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: r.x, y: r.y, width: r.width, height: r.height };
          }),
        want: { attr: { 'data-testid': 'createPollButton' } },
        label: '打开投票表单',
      });
      if (!openPoll.ok) {
        const reason = openPoll.why || 'create_poll_button_missing';
        unverified.push({ field: 'poll', reason });
        logger(`投票未确认（${reason}）`);
      } else {
        pollOpened = true;
        await delayFn(200);
        // Add extra choice inputs beyond the default 2 (up to 4)
        const extraCount = Math.min(4, poll.options.length) - 2;
        for (let e = 0; e < extraCount; e++) {
          await clickVerified(page, {
            locate: async () =>
              page.evaluate(() => {
                const el = document.querySelector('[role="dialog"] [data-testid="addPollChoice"]');
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return { x: r.x, y: r.y, width: r.width, height: r.height };
              }),
            want: { attr: { 'data-testid': 'addPollChoice' } },
            label: `新增投票选项 #${e + 3}`,
          });
          await delayFn(100);
        }
        // Fill choice inputs strictly by position order using React-safe native HTMLInputElement setter
        const fillStats = await page.evaluate((optsList) => {
          const inputs = [...document.querySelectorAll('[role="dialog"] input[type="text"]')];
          const nativeInputSetter =
            typeof HTMLInputElement !== 'undefined'
              ? Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
              : null;
          let filledCount = 0;
          let nativeUsed = false;
          let inputEvents = 0;
          let changeEvents = 0;
          for (let i = 0; i < Math.min(optsList.length, inputs.length); i++) {
            const el = inputs[i];
            const val = String(optsList[i]);
            if (typeof el.focus === 'function') el.focus();
            if (el._valueTracker && typeof el._valueTracker.setValue === 'function') {
              el._valueTracker.setValue(String(el.value ?? ''));
            }
            if (nativeInputSetter) {
              nativeInputSetter.call(el, val);
              nativeUsed = true;
            } else {
              el.value = val;
            }
            el.dispatchEvent(new Event('input', { bubbles: true }));
            inputEvents++;
            el.dispatchEvent(new Event('change', { bubbles: true }));
            changeEvents++;
            if (String(el.value || '') === val) filledCount++;
          }
          return { filledCount, totalInputs: inputs.length, nativeUsed, inputEvents, changeEvents };
        }, poll.options.slice(0, 4));

        // Set duration selects using React-safe native HTMLSelectElement setter
        const dur = normalizePollDuration(poll.duration_minutes);
        await page.evaluate((d) => {
          const nativeSelectSetter =
            typeof HTMLSelectElement !== 'undefined'
              ? Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
              : null;
          const setSel = (sel, v) => {
            const el = document.querySelector(sel);
            if (!el) return;
            const next = String(v);
            if (el._valueTracker && typeof el._valueTracker.setValue === 'function') {
              el._valueTracker.setValue(String(el.value ?? ''));
            }
            if (nativeSelectSetter) nativeSelectSetter.call(el, next);
            else el.value = next;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          };
          setSel('[role="dialog"] [data-testid="selectPollDays"]', d.days);
          setSel('[role="dialog"] [data-testid="selectPollHours"]', d.hours);
          setSel('[role="dialog"] [data-testid="selectPollMinutes"]', d.minutes);
        }, dur);

        await delayFn(200);
        if (fillStats.filledCount >= 2) {
          applied.push({ field: 'poll', value: fillStats.filledCount, readback: `${dur.days}d${dur.hours}h${dur.minutes}m` });
          logger(`投票已填 ✓（${fillStats.filledCount} 项，${dur.days}天${dur.hours}时${dur.minutes}分）`);
        } else {
          throw new Error(`poll_choice_inputs_not_found:${fillStats.filledCount}/${fillStats.totalInputs}`);
        }
      }
    } catch (err) {
      // Safe cleanup via removePollButton on cancel/error
      if (pollOpened) {
        await clickVerified(page, {
          locate: async () =>
            page.evaluate(() => {
              const el = document.querySelector('[role="dialog"] [data-testid="removePollButton"]');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { x: r.x, y: r.y, width: r.width, height: r.height };
            }),
          want: { attr: { 'data-testid': 'removePollButton' } },
          label: '异常时移除投票',
        }).catch(() => {});
      }
      const reason = String(err?.message || err);
      unverified.push({ field: 'poll', reason });
      logger(`投票未确认（${reason}）`);
    }
  } else {
    skipped.push('poll');
  }

  // 7. Optional cancel-only schedule verification (dialog-scoped trigger -> wait /compose/post/schedule -> close ONLY via app-bar-close!)
  let scheduleCancelled = false;
  if (verifyScheduleCancelOnly) {
    const schedOpen = await clickVerified(page, {
      locate: async () =>
        page.evaluate(() => {
          const el =
            document.querySelector('[role="dialog"] button[data-testid="scheduleOption"]') ||
            document.querySelector('[role="dialog"] [data-testid="scheduleOption"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return r && r.width > 0 && r.height > 0 ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
        }),
      want: { attr: { 'data-testid': 'scheduleOption' } },
      label: '打开定时安排表（仅校验后关闭）',
    });
    if (schedOpen.ok) {
      let schedState = { href: '', hasClose: false, hasHeading: false, selectCount: 0 };
      const schedStart = nowFn();
      const schedTimeoutMs = opts.scheduleTimeoutMs ?? 3000;
      let closeHow = '';
      try {
        while (nowFn() - schedStart <= schedTimeoutMs) {
          schedState = await page.evaluate(() => {
            const href = String(location.href || '');
            const heading = [...document.querySelectorAll('h2, [role="dialog"] h2')].some((h) =>
              /安排表|Schedule/i.test(String(h.textContent || ''))
            );
            const selectCount = document.querySelectorAll('[role="dialog"] select, select').length;
            const hasClose = !!(
              document.querySelector('button[data-testid="app-bar-close"]') ||
              document.querySelector('[data-testid="app-bar-close"]')
            );
            return { href, hasClose, hasHeading: heading, selectCount };
          });
          if (schedState.hasClose && (/\/compose\/post\/schedule/i.test(schedState.href) || schedState.hasHeading || schedState.selectCount >= 5)) {
            break;
          }
          await delayFn(150);
        }
      } finally {
        // Strictly cancel ONLY via button[data-testid="app-bar-close"] (never click confirm!)
        const cr = await clickVerified(page, {
          locate: async () =>
            page.evaluate(() => {
              const el =
                document.querySelector('button[data-testid="app-bar-close"]') ||
                document.querySelector('[data-testid="app-bar-close"]');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return r && r.width > 0 && r.height > 0 ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
            }),
          want: { attr: { 'data-testid': 'app-bar-close' } },
          label: '安全关闭安排表（绝不点确认按钮）',
        }).catch(() => ({ ok: false }));
        if (cr.ok) {
          scheduleCancelled = true;
          closeHow = 'closed_via_app_bar_close';
          const backStart = nowFn();
          while (nowFn() - backStart <= 2500) {
            const backOk = await page
              .evaluate(() => {
                const href = String(location.href || '');
                const hasEd = !!(
                  document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]') ||
                  document.querySelector('[data-testid="tweetTextarea_0"]')
                );
                return !/\/compose\/post\/schedule/i.test(href) && hasEd;
              })
              .catch(() => false);
            if (backOk) break;
            await delayFn(150);
          }
        }
      }
      if (scheduleCancelled) {
        applied.push({ field: 'schedule_at', value: 'cancel_only', readback: closeHow });
        logger(`schedule_at 定时面板已校验并安全关闭（未点击确认按钮，${closeHow}）`);
      } else {
        unverified.push({ field: 'schedule_at', reason: 'schedule_close_control_missing' });
        logger('schedule_at 定时面板校验未确认（schedule_close_control_missing）');
      }
    } else {
      const reason = schedOpen.why || 'schedule_option_missing';
      unverified.push({ field: 'schedule_at', reason });
      logger(`schedule_at 定时面板校验未确认（${reason}）`);
    }
  } else {
    skipped.push('schedule_at');
  }

  // 8. HARD REDLINE: Inspect Post button state ONLY — NEVER click tweetButton / tweetButtonInline!
  const postState = await page.evaluate(() => {
    const btn =
      document.querySelector('[role="dialog"] [data-testid="tweetButton"]') ||
      document.querySelector('[data-testid="tweetButtonInline"]');
    if (!btn) return { present: false, enabled: false, text: '' };
    const disabled = Boolean(btn.disabled || btn.getAttribute?.('aria-disabled') === 'true');
    return {
      present: true,
      enabled: !disabled,
      text: String(btn.textContent || '').trim(),
    };
  });

  if (postState.present) {
    logger(`发帖按钮：存在（未点击，"${postState.text || 'Post'}" enabled=${postState.enabled}）`);
  } else {
    warn(STEP, '未检出发帖按钮（请人工核对 composer 页面）');
  }

  return {
    ok: true,
    code: 'HANDOFF_READY',
    postButtonPresent: postState.present,
    postButtonEnabled: postState.enabled,
    postButtonClicked: false,
    scheduleCancelled,
    weightedChars: weightedLen,
    applied,
    unverified,
    skipped,
  };
}

// ── Autorun under EgoLite (skipped when __OP_NO_AUTORUN = true) ─────────────
(globalThis.__OP_NO_AUTORUN ? null : runDriver(async () => {
  const args = readArgs();
  const job = loadDriverJob({ opArgs: args });
  const f = job?.fields || {};
  const a = job?.assets || {};
  const fieldsReport = createFieldsReport(job?.field_sources, job?.required_fields, job?.provided_fields);

  let body = args.body !== undefined ? String(args.body) : f.body !== undefined ? String(f.body) : '';
  const bodyFileRaw = args.bodyFile || f.body_file || '';
  if (!body && bodyFileRaw) {
    const bf = path.isAbsolute(bodyFileRaw)
      ? bodyFileRaw
      : job?.job_file
        ? path.join(path.dirname(path.dirname(job.job_file)), bodyFileRaw)
        : abs(bodyFileRaw);
    if (fs.existsSync(bf)) body = fs.readFileSync(bf, 'utf8').trim();
  }
  assertXCharLimit(body);

  const images = Array.isArray(a.images) ? a.images : [];
  const video = a.video?.path || a.video || '';

  const spaceName = args.space || `${cfg.spacePrefix()}-x-post`;
  const task = await openSpaceAuto(spaceName, { spaceId: args.spaceId });
  const page = await getPage(task, args.pageLabel || 'p1');
  await page.goto(X_COMPOSE_URL, { timeout: 45000, waitUntil: 'domcontentloaded' }).catch((e) => {
    warn(STEP, `打开 X composer 页有告警（${e.message}），继续等待 SPA 水合检查`);
  });

  const fillRes = await fillXComposer(page, {
    body,
    images,
    video,
    altTexts: f.alt_texts,
    replySettings: f.reply_settings,
    poll: f.poll,
    scheduleAt: f.schedule_at,
  });

  if (fillRes.applied.length > 0) markSideEffect('draft');
  await shot(page, STEP, 'ready').catch(() => '');

  return finalizeXBrowserSlot({
    job,
    fieldsReport,
    fillRes,
    spaceId: task?.spaceId || '',
    spaceName: String(task?.name || spaceName),
    endpoint: 'handoff',
  });
}));
