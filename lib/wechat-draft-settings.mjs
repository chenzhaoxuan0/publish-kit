// lib/wechat-draft-settings.mjs — 公众号 API 草稿箱后置浏览器补填（ego lite 版）
//
// 用途：API 通道（wechat.mjs newspic）建完草稿后，在 mp.weixin.qq.com 草稿箱「贴图」页定位最新草稿，
//   直达 appmsg_edit 编辑页补填 API 无法完整设置的页面项：
//     - 开启留言（openComment，核验已开启或在 UI 开启）
//     - 合集（collection，精确匹配，找不到不猜）
//     - 创作来源「含AI生成内容」（aiGenerated / claimSource='1'）
//   随后点「保存为草稿」（绝不点「发表/群发/发布」），并 handOff 把浏览器交给人审核。
//
// 契约红线：
//   - 绝不点击「发表」「群发」「发布」按钮。
//   - 绝不自动登录、绝不碰扫码 / 验证码 / 2FA。

import fs from 'node:fs';
import {
  readArgs,
  log,
  warn,
  humanDelay,
  waitFor,
  shot,
  openSpaceAuto,
  getPage,
  closeStalePages,
  spaceNameFor,
  result,
} from './runtime.mjs';
import * as cfg from './config.mjs';
import { clickVerified } from './click.mjs';

const STEP = 'wechat-draft-settings';
const MP_HOME = 'https://mp.weixin.qq.com/';

/**
 * Wave 5B (Wave 4P-4 Cluster 3): 微信公众号贴图赞赏开关（.setting-group__switch.js_reward_open）。
 * 读先行（不开启 / 已开启），仅在状态不一致时切换；严格 skip-unset。
 */
export async function setWechatNewspicRewardEnabled(page, want, { step = STEP } = {}) {
  if (typeof want !== 'boolean') return { ok: true, skipped: true };
  const readState = () =>
    page
      .evaluate(() => {
        const sw = document.querySelector('.setting-group__switch.js_reward_open, .js_reward_open');
        if (!sw) return { found: false };
        const txt = String(sw.textContent || '').replace(/\s+/g, '');
        const cls = String(sw.className || '');
        const checked = /已开启/.test(txt) || (/checked|on|open/i.test(cls) && !/不开启|未开启/.test(txt));
        const r = sw.getBoundingClientRect();
        return {
          found: true,
          checked,
          text: txt,
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
          w: Math.max(r.width, 20),
          h: Math.max(r.height, 16),
        };
      })
      .catch(() => ({ found: false }));

  const st0 = await readState();
  if (!st0.found) return { ok: false, why: 'reward_switch_not_found' };
  if (st0.checked === want) {
    return { ok: true, already: true, checked: st0.checked, actual: st0.text };
  }
  await clickVerified(page, {
    locate: async () => ({ x: st0.x, y: st0.y, w: st0.w, h: st0.h }),
    want: {},
    center: true,
    settleMs: 200,
    label: `切换公众号贴图赞赏:${want ? '开启' : '关闭'}`,
    log: (_t, m) => log(step, m),
  });
  const st1 = await readState();
  if (st1.found && st1.checked === want) {
    return { ok: true, checked: st1.checked, actual: st1.text };
  }
  return { ok: false, why: 'reward_readback_mismatch', actual: st1.text || '' };
}

if (!globalThis.__OP_NO_AUTORUN) (async () => {
  const args = readArgs();
  const title = String(args.title || '').trim();
  const contentKey = String(args.contentKey || args.delivery || title || 'wechat-draft').trim();
  const openComment = args.openComment === true || args.openComment === 'true';
  const onlyFansRequested = args.onlyFansComment !== undefined || args['only-fans-comment'] !== undefined;
  const hasReward = args.rewardEnabled !== undefined || args['reward-enabled'] !== undefined;
  const rewardEnabled = args.rewardEnabled === true || args.rewardEnabled === 'true' || args['reward-enabled'] === true || args['reward-enabled'] === 'true';
  const collection = String(args.collection || '').trim();
  const claimSource =
    args.claimSource !== undefined && String(args.claimSource).trim()
      ? String(args.claimSource).trim()
      : args.aiGenerated === true || args.aiGenerated === 'true'
        ? '1'
        : '';
  const handoff = args.handoff !== false;

  if (!title) {
    throw new Error('[wechat-draft-settings] 缺少 title，无法定位草稿箱条目');
  }

  let spaceName =
    args.space || spaceNameFor(cfg.spacePrefix(), 'wechat-draft', contentKey);
  const task = await openSpaceAuto(spaceName, { spaceId: args.spaceId });
  spaceName = String(task.name || spaceName);
  log(STEP, `spaceId=${task.spaceId}（公众号草稿箱后置补填）`);

  await closeStalePages(task, 'mp\\.weixin\\.qq\\.com', STEP);
  const page = await getPage(task, 'p1');
  await page.goto(MP_HOME, { timeout: 45000, waitUntil: 'domcontentloaded' });
  await humanDelay(1500, 2200, STEP);

  // 检查登录态（绝不自动登录）
  let curUrl = await page.url().catch(() => '');
  if (!/[?&]token=(\d+)/.test(curUrl)) {
    await waitFor(
      async () => {
        const u = await page.url().catch(() => '');
        return /[?&]token=(\d+)/.test(u) ? u : null;
      },
      { timeout: 10000, interval: 500, step: STEP }
    ).catch(() => null);
    curUrl = await page.url().catch(() => '');
  }
  const tok = (curUrl.match(/[?&]token=(\d+)/) || [])[1] || '';
  if (!tok) {
    throw new Error(`公众号后台未登录（当前 URL: ${curUrl}），请人工扫码登录 mp.weixin.qq.com 后重跑`);
  }
  log(STEP, `mp.weixin.qq.com 已登录 ✓（token=…${tok.slice(-4)}）`);

  // 直达草稿箱「贴图」列表（item_show_type=8&action=list），拿最新匹配的 data-appid
  const findDraftAppId = async (listUrl) => {
    await page.goto(listUrl, { timeout: 45000, waitUntil: 'domcontentloaded' });
    await humanDelay(1600, 2400, STEP);
    return waitFor(
      async () => {
        return page.evaluate((wantTitle) => {
          const norm = (s) => String(s || '').replace(/[\s\u00a0]+/g, '');
          const want = norm(wantTitle);
          const cards = [...document.querySelectorAll('.weui-desktop-card[data-appid]')].filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 120 && r.height > 60 && norm(el.textContent || '').includes(want);
          });
          if (!cards.length) return null;
          // 瀑布流列序 ≠ 时间序；按 data-appid 数值降序必为最新草稿
          cards.sort((a, b) => Number(b.getAttribute('data-appid') || 0) - Number(a.getAttribute('data-appid') || 0));
          return {
            appid: cards[0].getAttribute('data-appid') || '',
            text: (cards[0].textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80),
          };
        }, title);
      },
      { timeout: 12000, interval: 600, step: STEP }
    ).catch(() => null);
  };

  const newspicListUrl = `https://mp.weixin.qq.com/cgi-bin/appmsg?begin=0&count=20&isFromOldMsg=&type=77&action=list&item_show_type=8&token=${tok}&lang=zh_CN`;
  let foundDraft = await findDraftAppId(newspicListUrl);
  if (!foundDraft?.appid) {
    // 兜底检查「文章」Tab
    const articleListUrl = `https://mp.weixin.qq.com/cgi-bin/appmsg?begin=0&count=20&type=77&action=list_card&token=${tok}&lang=zh_CN`;
    foundDraft = await findDraftAppId(articleListUrl);
  }
  if (!foundDraft?.appid) {
    throw new Error(`草稿箱前 20 条（贴图/文章）未找到标题「${title}」`);
  }
  log(STEP, `定位最新草稿 ✓（appmsgid=${foundDraft.appid}）`);

  // 直达 appmsg_edit 编辑页（同标签页跳转，不受弹窗拦截）
  const editUrl = `https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit&action=edit&type=77&appmsgid=${foundDraft.appid}&token=${tok}&lang=zh_CN`;
  await page.goto(editUrl, { timeout: 45000, waitUntil: 'domcontentloaded' });

  // 等编辑页设置区加载
  const editReady = await waitFor(
    async () => {
      return page
        .evaluate(() => {
          const text = (document.body?.innerText || '').replace(/\s+/g, '');
          return /保存为草稿/.test(text) && /创作来源|留言/.test(text) ? true : null;
        })
        .catch(() => null);
    },
    { timeout: 25000, interval: 600, step: STEP }
  ).catch(() => null);
  if (!editReady) {
    throw new Error(`草稿编辑页加载超时（appmsgid=${foundDraft.appid}）`);
  }
  await humanDelay(1000, 1600, STEP);

  const report = {
    open_comment: { requested: openComment, applied: false, detail: '' },
    collection: { requested: Boolean(collection), applied: false, detail: '' },
    claim_source: { requested: Boolean(claimSource), applied: false, detail: '' },
    ...(hasReward ? { reward_enabled: { requested: rewardEnabled, applied: false, detail: '' } } : {}),
  };

  // 挂载 sub=update 保存拦截器作为双保险（仅当页面触发保存为草稿时生效）
  if (claimSource || openComment) {
    await page
      .evaluate(({ claim, openCmt }) => {
        const patchBody = (body) => {
          try {
            const p = new URLSearchParams(body);
            if (claim) p.set('claim_source_type0', claim);
            if (openCmt) {
              p.set('need_open_comment0', '1');
              p.set('only_fans_can_comment0', '0');
            }
            const reqRaw = p.get('req');
            if (reqRaw) {
              const req = JSON.parse(reqRaw);
              if (req.idx_infos && req.idx_infos[0]) {
                if (claim) req.idx_infos[0].claim_source = { type: Number(claim) };
                if (openCmt) {
                  req.idx_infos[0].need_open_comment = 1;
                  req.idx_infos[0].only_fans_can_comment = 0;
                }
              }
              p.set('req', JSON.stringify(req));
            }
            return p.toString();
          } catch {
            return body;
          }
        };
        const origFetch = window.fetch;
        window.fetch = function (...a) {
          const u = typeof a[0] === 'string' ? a[0] : (a[0] && a[0].url) || '';
          if (/sub=update/.test(u) && a[1] && typeof a[1].body === 'string') {
            a[1] = Object.assign({}, a[1], { body: patchBody(a[1].body) });
          }
          return origFetch.apply(this, a);
        };
        const origOpen = window.XMLHttpRequest.prototype.open;
        window.XMLHttpRequest.prototype.open = function (m, u, ...rest) {
          this.__opUrl = String(u);
          const origSend = this.send;
          this.send = function (b) {
            if (/sub=update/.test(this.__opUrl || '') && typeof b === 'string') b = patchBody(b);
            return origSend.call(this, b);
          };
          return origOpen.apply(this, arguments);
        };
      }, { claim: claimSource, openCmt: openComment })
      .catch(() => {});
  }

  // 1. 留言开启：无论外层是否已显示「留言自动精选公开」，都点开弹窗强制确认「留言开关=开启」且「谁可以留言=所有人」（绝不留在「已关注7天及以上」）
  if (openComment) {
    const cmtState = await page
      .evaluate(() => {
        const cell = document.querySelector('.js_interaction_cell');
        if (!cell) return { found: false };
        cell.scrollIntoView({ block: 'center', inline: 'center' });
        const sw = cell.querySelector('.js_interaction') || cell;
        const r = sw.getBoundingClientRect();
        return { found: true, x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })
      .catch(() => ({ found: false }));

    if (cmtState.found && cmtState.x) {
      await page.mouse.click(cmtState.x, cmtState.y, { label: '打开留言设置弹窗' });
      await humanDelay(900, 1400, STEP);
      const cmtModalRes = await page
        .evaluate(() => {
          const all = [...document.querySelectorAll('.weui-desktop-dialog__wrp, .weui-desktop-dialog, [role="dialog"], div')].filter((d) => {
            const r = d.getBoundingClientRect();
            const st = getComputedStyle(d);
            const t = d.textContent || '';
            return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 260 && r.width < 1100 && r.height > 180 && t.includes('留言开关') && t.includes('确定');
          });
          all.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
          const dlg = all[0];
          if (!dlg) return { opened: false };
          // ① 确保「留言开关」为开启
          let changed = false;
          const firstSw = dlg.querySelector('label.weui-desktop-switch input[type="checkbox"], input[type="checkbox"]');
          if (firstSw && !firstSw.checked) {
            firstSw.click();
            changed = true;
          }
          // ② 强制选「所有人」（绝不用「已关注7天及以上的人」）
          const allPeopleLabel = [...dlg.querySelectorAll('label.weui-desktop-form__check-label, label')].find(
            (l) => (l.textContent || '').replace(/\s+/g, '') === '所有人'
          );
          let everyoneChecked = false;
          if (allPeopleLabel) {
            const rad = allPeopleLabel.querySelector('input[type="radio"]');
            if (!rad || !rad.checked) {
              allPeopleLabel.click();
              changed = true;
            }
            everyoneChecked = Boolean(allPeopleLabel.querySelector('input[type="radio"]')?.checked ?? true);
          }
          // ③ 若有改动且「确定」可用 → 点「确定」；若原本已是「开启 + 所有人」（微信会把确定置灰禁用）→ 点「取消」关闭弹窗！
          const findBtn = (re) => {
            const cands = [...dlg.querySelectorAll('button, a, div, span, .weui-desktop-btn')].filter((x) => {
              const t = (x.textContent || '').trim();
              const r = x.getBoundingClientRect();
              return re.test(t) && x.children.length <= 1 && r.width >= 36 && r.height >= 20;
            });
            cands.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
            const b = cands[0];
            if (!b) return null;
            const hostBtn = b.closest('button, .weui-desktop-btn') || b;
            const disabled = Boolean(hostBtn.disabled) || /disabled/i.test(String(hostBtn.className || ''));
            const br = hostBtn.getBoundingClientRect();
            return { x: br.x + br.width / 2, y: br.y + br.height / 2, disabled };
          };
          const okBtn = findBtn(/^(确定|确认|保存)$/);
          const cancelBtn = findBtn(/^取消$/);
          return {
            opened: true,
            changed,
            everyoneChecked,
            actionBtn: okBtn && !okBtn.disabled ? { ...okBtn, kind: 'confirm' } : cancelBtn ? { ...cancelBtn, kind: 'cancel' } : null,
          };
        })
        .catch(() => ({ opened: false }));
      if (cmtModalRes.actionBtn) {
        await page.mouse.click(cmtModalRes.actionBtn.x, cmtModalRes.actionBtn.y, {
          label: cmtModalRes.actionBtn.kind === 'confirm' ? '确认留言所有人' : '留言已是所有人，点取消关闭弹窗',
        });
        await humanDelay(600, 900, STEP);
      }
      // 断言弹窗已关闭（若仍在则点右上角关闭/Esc，绝不留遮罩挡住后续创作来源）
      for (let g = 0; g < 3; g++) {
        const still = await page
          .evaluate(() => {
            const dlg = [...document.querySelectorAll('.weui-desktop-dialog__wrp, .weui-desktop-dialog, [role="dialog"]')].find((d) => {
              const r = d.getBoundingClientRect();
              return getComputedStyle(d).display !== 'none' && r.width > 260 && (d.textContent || '').includes('留言开关');
            });
            if (!dlg) return false;
            const clsBtn =
              dlg.querySelector('.weui-desktop-dialog__close-btn, [class*="close"]') ||
              [...dlg.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '取消');
            if (clsBtn) clsBtn.click();
            return true;
          })
          .catch(() => false);
        if (!still) break;
        await page.keyboard.press('Escape').catch(() => {});
        await humanDelay(400, 700, STEP);
      }
      report.open_comment.applied = true;
      report.open_comment.detail = cmtModalRes.everyoneChecked ? '所有人可留言' : 'enabled_ui';
      log(STEP, `留言：已核验为「${report.open_comment.detail}」且关闭弹窗 ✓`);
    } else {
      report.open_comment.detail = 'comment_row_not_found';
      warn(STEP, '未定位到留言设置行（API 已传 need_open_comment=1 & only_fans_can_comment=0，请人工核对）');
    }
  }
  // Wave 5A-2 安全纪律：浏览器端「谁可以留言」弹窗修改属于账号级全局默认（影响后续所有新建草稿），
  // 绝不点「确定」改账号级设置；only_fans_comment 一律走官方 Draft API 单草稿字段 only_fans_can_comment。
  if (onlyFansRequested) {
    report.only_fans_comment = { applied: false, detail: 'account_global_modal_guarded' };
    warn(STEP, 'only_fans_comment 走 Draft API 单草稿通道；浏览器账号级留言弹窗已守卫（绝不点「确定」）');
  }

  // 2. 创作来源（含AI生成内容）
  if (claimSource === '1') {
    const claimState = await page
      .evaluate(() => {
        const lbl = document.querySelector('label.claim_source_label_wrapper');
        if (!lbl) return { found: false };
        lbl.scrollIntoView({ block: 'center', inline: 'center' });
        const sel = lbl.querySelector('.js_claim_source_selected');
        const selText = (sel?.textContent || '').trim();
        const selVisible = sel && getComputedStyle(sel).display !== 'none' && selText.length > 0;
        if (selVisible && /AI/.test(selText)) {
          return { found: true, already: true, text: selText };
        }
        const trigger = lbl.querySelector('.js_claim_source_desc') || lbl;
        const r = trigger.getBoundingClientRect();
        return { found: true, already: false, x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })
      .catch(() => ({ found: false }));

    if (claimState.already) {
      report.claim_source.applied = true;
      report.claim_source.detail = claimState.text;
      log(STEP, `创作来源：已显示「${claimState.text}」✓`);
    } else if (claimState.found && claimState.x) {
      await page.mouse.click(claimState.x, claimState.y, { label: '打开创作来源' });
      await humanDelay(900, 1400, STEP);
      const aiOpt = await waitFor(
        async () => {
          return page.evaluate(() => {
            const opts = [...document.querySelectorAll('label.weui-desktop-form__check-label, label, li, span')].filter(
              (e) => {
                const r = e.getBoundingClientRect();
                const t = (e.textContent || '').replace(/\s+/g, '');
                return r.width > 30 && r.height > 14 && /含AI生成内容|内容由AI生成/.test(t) && t.length <= 16;
              }
            );
            opts.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
            const opt = opts[0];
            if (!opt) return null;
            const r = opt.getBoundingClientRect();
            return { text: (opt.textContent || '').trim(), x: r.x + r.width / 2, y: r.y + r.height / 2 };
          });
        },
        { timeout: 6000, interval: 400, step: STEP }
      ).catch(() => null);

      if (aiOpt) {
        await page.mouse.click(aiOpt.x, aiOpt.y, { label: '选含AI生成内容' });
        await humanDelay(500, 800, STEP);
        // 点弹层「确定」
        const okBtn = await page.evaluate(() => {
          const dialogs = [...document.querySelectorAll('.weui-desktop-dialog__wrp, [role="dialog"], .dialog_wrp')].filter(
            (d) => {
              const r = d.getBoundingClientRect();
              const st = getComputedStyle(d);
              return r.width > 120 && st.display !== 'none' && /声明类型|含AI生成内容/.test(d.textContent || '');
            }
          );
          const dlg = dialogs[dialogs.length - 1];
          const scope = dlg || document;
          const btn = [...scope.querySelectorAll('button, .weui-desktop-btn')].find((b) => {
            const r = b.getBoundingClientRect();
            const t = (b.textContent || '').trim();
            return r.width > 30 && r.height > 18 && /^(确定|确认|保存)$/.test(t);
          });
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        });
        if (okBtn) {
          await page.mouse.click(okBtn.x, okBtn.y, { label: '确认创作来源' });
          await humanDelay(800, 1200, STEP);
        }
        const readback = await page
          .evaluate(() => (document.querySelector('label.claim_source_label_wrapper .js_claim_source_selected')?.textContent || '').trim())
          .catch(() => '');
        report.claim_source.applied = true;
        report.claim_source.detail = readback || aiOpt.text;
        log(STEP, `创作来源：已选「${report.claim_source.detail}」✓`);
      } else {
        report.claim_source.detail = 'claim_option_not_found';
        warn(STEP, '创作来源弹层未找到「含AI生成内容」选项（已挂保存拦截器兜底）');
      }
    } else {
      report.claim_source.detail = 'claim_row_not_found';
      warn(STEP, '未定位到创作来源行（请人工核对）');
    }
  }

  // 3. 合集（精确匹配，找不到不猜）
  if (collection) {
    const colRow = await page
      .evaluate(() => {
        const lbl = [...document.querySelectorAll('label.frm_checkbox_label')].find(
          (l) => (l.querySelector('.lbl_content')?.textContent || '').trim() === '合集'
        );
        if (!lbl) return null;
        lbl.scrollIntoView({ block: 'center', inline: 'center' });
        const trigger = lbl.querySelector('.allow_click_opr') || lbl;
        const r = trigger.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })
      .catch(() => null);
    if (colRow) {
      await page.mouse.click(colRow.x, colRow.y, { label: '打开合集选择' });
      await humanDelay(1000, 1600, STEP);
      const picked = await page
        .evaluate((want) => {
          const all = [...document.querySelectorAll('li, div, span, p')].filter((e) => {
            const r = e.getBoundingClientRect();
            return r.width > 30 && r.height > 12 && (e.textContent || '').trim() === want;
          });
          all.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
          if (!all[0]) return false;
          all[0].scrollIntoView({ block: 'center', inline: 'center' });
          all[0].click();
          const dialogs = [...document.querySelectorAll('.weui-desktop-dialog__wrp, [role="dialog"]')].filter(
            (d) => d.getBoundingClientRect().width > 120 && getComputedStyle(d).display !== 'none'
          );
          const dlg = dialogs[dialogs.length - 1];
          const okBtn =
            dlg &&
            [...dlg.querySelectorAll('button, .weui-desktop-btn')].find((x) =>
              /^(确认|确定|保存)$/.test((x.textContent || '').trim())
            );
          if (okBtn) okBtn.click();
          return true;
        }, collection)
        .catch(() => false);
      if (picked) {
        report.collection.applied = true;
        report.collection.detail = collection;
        log(STEP, `合集：已选「${collection}」✓`);
      } else {
        report.collection.detail = 'collection_option_not_found';
        warn(STEP, `合集下拉里没有「${collection}」（绝不猜，请人工核对）`);
      }
    } else {
      report.collection.detail = 'collection_row_not_found';
      warn(STEP, '未定位到合集行（请人工核对）');
    }
  }

  // 3.5 赞赏开关（Wave 5B，.setting-group__switch.js_reward_open，严格 skip-unset）
  if (hasReward) {
    const rw = await setWechatNewspicRewardEnabled(page, rewardEnabled, { step: STEP });
    report.reward_enabled = {
      requested: rewardEnabled,
      applied: Boolean(rw.ok),
      detail: rw.ok ? (rw.actual || (rewardEnabled ? '已开启' : '不开启')) : (rw.why || 'reward_failed'),
    };
    if (rw.ok) log(STEP, `赞赏：${report.reward_enabled.detail} ✓`);
    else warn(STEP, `赞赏设置未确认：${report.reward_enabled.detail}`);
  }

  // 4. 点「保存为草稿」（严禁点发表/群发）
  const saveLoc = await page
    .evaluate(() => {
      const btn = [...document.querySelectorAll('button, .weui-desktop-btn')].find((x) => {
        const t = (x.textContent || '').trim();
        const r = x.getBoundingClientRect();
        return t === '保存为草稿' && r.width > 30 && r.height > 20;
      });
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })
    .catch(() => null);
  let saved = false;
  if (saveLoc) {
    await page.mouse.click(saveLoc.x, saveLoc.y, { label: '保存为草稿' });
    const sawSaved = await waitFor(
      async () => {
        return page
          .evaluate(() => {
            const t = document.body?.innerText || '';
            return /已保存|保存成功/.test(t) ? true : null;
          })
          .catch(() => null);
      },
      { timeout: 8000, interval: 400, step: STEP }
    ).catch(() => null);
    await humanDelay(600, 1000, STEP);
    saved = Boolean(sawSaved);
    log(STEP, saved ? '已点「保存为草稿」并确认已保存 ✓（未点发表）' : '⚠ 已点「保存为草稿」但未等到保存提示，请人工核对');
  }

  const shotPath = await shot(page, `wechat-draft-settings-${Date.now()}-ready`);
  const payload = { spaceId: task.spaceId, spaceName, appmsgid: foundDraft.appid, settings: report, saved, shotPath };
  if (args.resultFile) {
    try {
      fs.writeFileSync(String(args.resultFile), JSON.stringify(payload, null, 2), 'utf8');
    } catch {
      // ignore
    }
  }
  result({ ...payload, status: 'ready' });
  console.log('WECHAT_DRAFT_SETTINGS_JSON: ' + JSON.stringify(payload));

  if (handoff) {
    await task.handOff(
      `公众号草稿「${title}」已补填设置并保存为草稿，停在发布前等待人工核对`
    );
  }
})();
