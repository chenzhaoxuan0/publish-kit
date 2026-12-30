// platforms/toutiao-video.mjs — 今日头条**视频**（西瓜创作上传页）填单（ego lite 版）
//
// 用途：把已生成好的视频物料（mp4 + 可选简介）填进头条号「发布视频」页
//   https://mp.toutiao.com/profile_v4/xigua/upload-video，**停在「发布」前**。
//   终点由用户人工点击，本脚本一步也不越界。
//
// ── 页面形态（全部来自 R12 live 探针，2026-12-24，依据实测 DOM 与截图，**不臆造**）─────
//   入口   mp.toutiao.com/profile_v4/xigua/upload-video（tab：发布视频 / 创建合集）
//   上传   隐藏 input accept=".mp4,.flv,.wmv,.avi,.mov,…"（multiple）—— 探针 setInputFiles
//          直传成功，4s 合成视频 4s 后表单就绪（出现「上传成功」+ 表单区块）
//   标题   input[placeholder=请输入 1～30 个字符]，**上传成功后平台自动预填文件名**
//          （探针：value="probe-4s"）→ 本驱动必须显式覆盖并回读
//   简介   textarea[placeholder=请输入视频简介]，计数器 0/400
//   封面   （R14-B 本地上传线，探针 toutiao-video-cover-probe.md §1-§5）「上传封面」入口 →
//          全屏弹层 m-xigua-dialog m-poster-upgrade → 「本地上传」tab → **懒挂载** file input
//          （accept=image/jpg,image/jpeg,image/png,image/x-png,image/webp，**不弹 chooser**，
//          直接 setInputFiles）→ 弹层原位切 xigua-image-editor-core 编辑器（canvas 锁 16:9）
//          → btn-sure「确定」→ **必出二级确认** .m-dialog-edit 的 button.m-button.red「确定」
//          （全页唯一红按钮，禁文案最小面积定位）→ 双弹层闭合写回表单。回读锚 =
//          .xigua-poster-editor .bg[style*=background-image]（blob 停留，不换 CDN）+
//          .xigua-image-modify（编辑/替换）—— 是 background-image **不是 <img>**。
//          可选：无资产时维持现状（平台默认抽帧）交人工，页面「* 封面」必填星标由人补。
//   声明   「作品声明」7 项 checkbox（byte-checkbox-group，文案以 DOM 叶子为准）：
//          取自站外 / 引用站内 / 自行拍摄 / AI生成 / 虚构演绎，故事经历 /
//          投资观点，仅供参考 / 健康医疗分享，仅供参考
//          ⚠ 与文章线不同：这里叫「取自站外」「AI生成」（文章线是「取材网络」「引用AI」），勿混用
//   谁可以看 3 枚举 radio（byte-radio-group）：公开 / 粉丝可见 / 仅我可见；
//          默认公开但 **DOM 无选中标记**（探针三枚 radio checked 全 false）→ 同 B站口径
//   生成图文  label.byte-checkbox「勾选后额外得图文创作收益」—— **激励类，只读禁止写入**
//   业务字段  话题（上限 11）/ 合集 / 扩展链接 —— 红线#3 不猜，只告警
//   底部   存草稿 / 定时发布 / **发布**（byte-btn-primary）→ 发布永不点
//   弹层   「视频生成图文…额外收益」引导 popover（mp-func-guide-dismiss「我知道了」）——
//          只关引导弹层，不碰其它任何弹窗
//
// ── 红线 ──────────────────────────────────────────────────────────────
//   · 绝不点「发布」（也不点「存草稿」「定时发布」—— 都会产生平台侧副作用）。
//   · 绝不自动登录 / 过验证码 / 2FA（登录失效立即停，请用户在 ego lite 窗口扫码）。
//   · 话题 / 合集 / 扩展链接 → 绝不替用户猜（红线#3），只告警。
//   · 「生成图文」只读：发现意外勾选态立即告警并阻塞自动发布（本线 schema 无 auto_publish，
//     天然 handoff-only，双保险）。
//   · 上传的未发布视频**不删**（交割后是用户的发布物；失败残留由 owner 按既有口径清理）。
//
// 运行（必须经 ego-run.ps1）：
//   pwsh -File 06_tools/ego-run.ps1 -Script .agents/skills/ego-publish/platforms/toutiao-video.mjs \
//         -ScriptArgs '{"video":"C:/abs/x.mp4","title":"标题","bodyFile":"C:/abs/body.txt",
//                        "declarations":["AI生成"],"visibility":"followers",...}'
//
// 字段枚举（与 schemas/targets/toutiao.video.json 一致）：
//   declarations ⊆ [自行拍摄, 引用站内, 取自站外, AI生成, 虚构演绎，故事经历,
//                    投资观点，仅供参考, 健康医疗分享，仅供参考]
//   visibility ∈ [public(公开), followers(粉丝可见), self(仅我可见)]
//   cover（R14-B 起 optional）jpg/jpeg/png/webp，16:9 建议 ≥1920×1080、≤20MB（help 实拍口径）

import fs from 'node:fs';
import path from 'node:path';
import {
  readArgs, requireArg, log, warn, humanDelay, waitFor, shot, openSpaceAuto,
  materialGuard, abs, slash, result, runDriver, markSideEffect, createSlotFinisher, sleep,
} from '../lib/runtime.mjs';
import * as cfg from '../lib/config.mjs';
import { assertAutoAllowed } from '../lib/platforms.mjs';
import { assertNotRepeated, handoffPending, allowRepeatFlag } from '../lib/ledger.mjs';
import { loadDriverJob, writeIntentAtomic, createFieldsReport } from '../lib/driver-contract.mjs';
import { risk } from '../lib/slot-report.mjs';
import { clickVerified } from '../lib/click.mjs';
import { classifyScheduleSpec, fillToutiaoSchedule, SCHEDULE_MODE } from '../lib/toutiao-schedule.mjs';

const STEP = 'toutiao-video';

const UPLOAD_URL = 'https://mp.toutiao.com/profile_v4/xigua/upload-video';

/** 平台硬上限（探针实测，validator 同口径分档） */
const TITLE_MAX = 30;
const BODY_MAX = 400;

/** 作品声明 7 枚举（= 探针 DOM 叶子全等文案；顺序即页面顺序） */
export const TOUTIAO_VIDEO_DECLARATIONS = [
  '自行拍摄',
  '引用站内',
  '取自站外',
  'AI生成',
  '虚构演绎，故事经历',
  '投资观点，仅供参考',
  '健康医疗分享，仅供参考',
];

/** 谁可以看 3 枚举 → 页面文案（R12 探针：默认公开，DOM 无选中标记） */
export const TOUTIAO_VIDEO_VISIBILITY = { public: '公开', followers: '粉丝可见', self: '仅我可见' };

const TITLE_SELS = [
  'input[placeholder="请输入 1～30 个字符"]',
  '.form-item-title input[type="text"]',
  '.form-item-title input',
];
const BODY_SELS = [
  'textarea[placeholder="请输入视频简介"]',
  '.form-item-abstract textarea',
];

// ── 可离线测的纯逻辑 ──────────────────────────────────────────────────────

/** 归一化声明清单： Trim → 去重 → 按 7 枚举拆「认识/不认识」（不认识的绝不猜） */
export function normalizeDeclarations(values) {
  const list = (Array.isArray(values) ? values : String(values || '').split(/[,;、\s]+/))
    .map((x) => String(x ?? '').trim())
    .filter(Boolean);
  const seen = new Set();
  const deduped = list.filter((x) => (seen.has(x) ? false : (seen.add(x), true)));
  const known = deduped.filter((x) => TOUTIAO_VIDEO_DECLARATIONS.includes(x));
  const unknown = deduped.filter((x) => !TOUTIAO_VIDEO_DECLARATIONS.includes(x));
  return { known, unknown, all: deduped };
}

/**
 * 字段来源标签（RT-R14B-D2，r14-05 phase3 实测）：field_sources 优先，缺省兜底 'args'。
 * 唯一特判是 cover —— 它有第二条供给通路（assets.cover 投递单 → publish-all covers[0] →
 * --cover CLI → args.cover），bundle-validator 的 field_sources 只看 publish.json 的 fields，
 * 看不到这条通路，会把 cover 标成 skipped_unset。args.cover 实际有值而 field_sources 仍是
 * skipped_unset 时如实改报 'args'（fields.cover 通路时 field_sources 已带真实 origin，
 * 保持不动），防 slot-report 把 'skipped_unset' 归入 CONFIG_SOURCES 误发 config-default 提醒。
 */
export function fieldSourceOf(fieldSources, field, argsValue) {
  const fs = fieldSources?.[field];
  if (
    field === 'cover' &&
    argsValue &&
    String(typeof fs === 'object' && fs !== null ? fs.source : fs) === 'skipped_unset'
  ) {
    return 'args';
  }
  return fs || 'args';
}

// ── 页面读数 / 填写（导出以便离线 mock DOM 测试；evaluate 闭包全部自包含）──────

/** 读作品声明 7 项当前态（byte-checkbox-group；label 全等文案 + input.checked / checked 类多信号） */
export function readDeclarationsState(page) {
  return page
    .evaluate(() => {
      const visible = (el) => el && el.offsetParent !== null;
      const labels = [...document.querySelectorAll('label.byte-checkbox')].filter((l) => {
        const wrap = l.closest('.source-info-wrap, [class*="source"]');
        if (!wrap) return false;
        const t = (l.textContent || '').trim();
        return Boolean(t) && t.length <= 20 && visible(l);
      });
      return labels.map((l) => {
        // 文本叶子取「叶子集合里文本最长者」：byte-ui 的 label 里可能同时有图标容器叶子
        // （空文本）和文案叶子，取第一个会被图标叶子抢走 → 读成空文案、全量失配。
        const leaves = [...l.querySelectorAll('*')].filter((el) => el.childElementCount === 0);
        const text = leaves
          .map((el) => String(el.textContent || '').trim())
          .sort((a, b) => b.length - a.length)[0] || '';
        const inp = l.querySelector('input[type="checkbox"]');
        const cls = String(l.className || '');
        const r = l.getBoundingClientRect();
        return {
          text,
          checked: Boolean((inp && inp.checked) || /checked/i.test(cls)),
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
          w: r.width,
          h: r.height,
        };
      });
    })
    .catch(() => []);
}

/**
 * 勾「作品声明」：显式给值逐项勾选 + 回读（input.checked 或 checked 类），读不到如实 unverified。
 * 7 枚举外的值绝不猜（红线#3）；platform 预填外的默认全不勾，未给值 = 保持平台默认。
 */
export async function applyDeclarations(page, wanted, { fieldsReport, srcOf, warnFn = () => {}, logFn = () => {} } = {}) {
  const src = srcOf('declarations');
  const { known, unknown, all } = normalizeDeclarations(wanted);
  let state = await readDeclarationsState(page);
  // W-4: 只读记录 7 项声明当前勾选态（未传值零点击）
  const snapSummary = TOUTIAO_VIDEO_DECLARATIONS.map((name) => {
    const hit = state.find((x) => x.text === name);
    return `${name}=${hit ? (hit.checked ? 'on' : 'off') : 'missing'}`;
  }).join(', ');
  logFn(STEP, `[W-4] 作品声明7项只读快照：${snapSummary}`);
  if (!all.length) {
    if (fieldsReport) fieldsReport.skippedUnset('declarations', 'unset');
    return { applied: [], unconfirmed: [] };
  }
  if (unknown.length) {
    warnFn(`declarations 里有视频线不认识的值（${unknown.join('、')}）—— 视频线 7 枚举见 schema（注意文案与文章线不同）→ 这些项不猜，请人工勾选`);
  }
  if (!known.length) {
    // 只有未知值：整组如实 unverified（清单同一字段只落一桶，先定局再落桶）
    if (fieldsReport) fieldsReport.unverified('declarations', src, all, `unsupported_declaration_values: ${unknown.join(',')}`);
    return { applied: [], unconfirmed: all };
  }

  const applied = [];
  const unconfirmed = [];
  for (const text of known) {
    const hit = () => state.find((x) => x.text === text);
    let cur = hit();
    if (!cur) {
      // 延迟渲染兜底：滚一轮再读（探针：声明区在高级设置折叠内容之后）
      await humanDelay(600, 1000, STEP);
      state = await readDeclarationsState(page);
      cur = hit();
    }
    if (!cur) {
      unconfirmed.push(text);
      continue;
    }
    if (!cur.checked) {
      // 带校验的点击（仓库统一口径，新点击一律走 clickVerified）：
      //   校验坐标上确实是该声明的 label → 点 → until=input.checked/checked 类回读；
      //   坐标被浮层盖住等校验不过 → 退 DOM click（byte-ui 事件代理接冒泡）→ 再 until。
      const declClick = await clickVerified(page, {
        locate: async () => {
          const st = await readDeclarationsState(page);
          const t = st.find((x) => x.text === text);
          return t && t.w > 0 ? { x: t.x, y: t.y, w: t.w, h: t.h } : null; // 中心点口径（center:true）
        },
        want: { texts: [text], cls: 'byte-checkbox', contains: true },
        center: true,
        settleMs: 300,
        untilMs: 2500,
        label: `勾选作品声明-${text}`,
        until: async () => {
          const st = await readDeclarationsState(page);
          const t = st.find((x) => x.text === text);
          return Boolean(t && t.checked);
        },
        fallback: {
          dom: () =>
            page.evaluate((t) => {
              const visible = (el) => el && el.offsetParent !== null;
              const lab = [...document.querySelectorAll('label.byte-checkbox')].find(
                (l) =>
                  l.closest('.source-info-wrap, [class*="source"]') &&
                  visible(l) &&
                  [...l.querySelectorAll('*')].some((el) => el.childElementCount === 0 && (el.textContent || '').trim() === t)
              );
              if (lab) (lab.querySelector('input[type="checkbox"]') || lab).click();
            }, text),
        },
        log: (_tag, msg) => logFn(STEP, msg),
      }).catch(() => ({ ok: false, found: false, why: 'click_error' }));
      await humanDelay(300, 600, STEP);
      state = await readDeclarationsState(page);
      cur = hit();
      if (cur && cur.checked) {
        applied.push(text);
      } else {
        unconfirmed.push(text);
        logFn(STEP, `作品声明「${text}」点击未生效：${declClick.why || (declClick.found ? '点后回读未翻转' : '选项未找到')}`);
      }
    } else {
      applied.push(text); // 已是勾选态（如重跑）：视为达成，不重复点
    }
  }
  if (fieldsReport) {
    // 同一字段只落一桶（createFieldsReport 按 field 覆盖写）：全部认识的项勾成且无未知值
    // 才算 applied；否则整组 unverified，把已勾/未确认/未知值细节都带进 reason（不谎报 complete）。
    if (applied.length === known.length && !unconfirmed.length && !unknown.length) {
      fieldsReport.applied('declarations', src, all, applied, 'checked readback（input.checked / checked 类回读）');
    } else {
      const missing = [...unconfirmed, ...unknown];
      const detail = applied.length
        ? `partially_applied（已勾 ${applied.join('、')}；未确认 ${missing.join('、')}）`
        : `declaration_not_applied（未确认：${missing.join('、')}）`;
      fieldsReport.unverified(
        'declarations',
        src,
        all,
        detail + (unknown.length ? `；unsupported_declaration_values: ${unknown.join(',')}` : '')
      );
    }
  }
  // unconfirmed 含「未确认的认识项」+「不认识的未知值」（都 = 页面上没落实的）
  return { applied, unconfirmed: [...unconfirmed, ...unknown] };
}

/** 读「谁可以看」3 枚举当前态（多信号：input.checked / checked 类 / aria-checked） */
export function readVisibilityState(page) {
  return page
    .evaluate(() => {
      const visible = (el) => el && el.offsetParent !== null;
      const labels = [...document.querySelectorAll('label.byte-radio')].filter(
        (l) => visible(l) && (l.textContent || '').trim().length <= 12
      );
      return labels.map((l) => {
        // 同 readDeclarationsState：叶子取文本最长者（防图标空叶子抢 first）
        const leaves = [...l.querySelectorAll('*')].filter((el) => el.childElementCount === 0);
        const text = leaves
          .map((el) => String(el.textContent || '').trim())
          .sort((a, b) => b.length - a.length)[0] || '';
        const inp = l.querySelector('input[type="radio"]');
        const cls = String(l.className || '');
        const aria = l.getAttribute ? l.getAttribute('aria-checked') : null;
        const r = l.getBoundingClientRect();
        return {
          text,
          checked: Boolean((inp && inp.checked) || /checked/i.test(cls) || aria === 'true'),
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
          w: r.width,
          h: r.height,
        };
      });
    })
    .catch(() => []);
}

/**
 * 「谁可以看」：public 默认免点（DOM 无标记=平台默认公开，同 B站 video_visibility 口径）；
 * followers/self 必须真点 + 回读复核，标记读不到如实 unverified（不谎报 applied）。
 */
export async function applyVisibility(page, want, { fieldsReport, srcOf, warnFn = () => {} } = {}) {
  const src = srcOf('visibility');
  if (want === undefined || want === null || want === '') {
    if (fieldsReport) fieldsReport.skippedUnset('visibility', 'unset');
    return { ok: false, skipped: true };
  }
  const label = TOUTIAO_VIDEO_VISIBILITY[String(want)];
  if (!label) {
    if (fieldsReport) fieldsReport.failed('visibility', src, want, want, 'invalid_enum');
    return { ok: false };
  }
  let state = await readVisibilityState(page);
  const byText = (t) => state.find((x) => x.text === t);
  const marked = state.filter((x) => x.checked);
  // 全组无任何选中标记 = 平台默认公开态（R12 探针实测默认 DOM 无标记）→ public 免点，不盲点
  if (want === 'public') {
    if (!marked.length) {
      if (fieldsReport) fieldsReport.applied('visibility', src, want, label, 'dom_no_marker_default_public（默认无标记=公开，免点留证）');
      return { ok: true, noClick: true };
    }
    const pub = byText(label);
    if (pub && pub.checked) {
      if (fieldsReport) fieldsReport.applied('visibility', src, want, label, 'already_at_target（先读后免点）');
      return { ok: true, noClick: true };
    }
  } else {
    const cur = byText(label);
    if (cur && cur.checked) {
      if (fieldsReport) fieldsReport.applied('visibility', src, want, label, 'already_at_target（先读后免点）');
      return { ok: true, noClick: true };
    }
  }
  const target = byText(label);
  if (!target) {
    await humanDelay(600, 1000, STEP);
    state = await readVisibilityState(page);
  }
  const tgt = byText(label) || target;
  if (!tgt || !(tgt.w > 0)) {
    if (fieldsReport) fieldsReport.unverified('visibility', src, want, 'radio_target_not_found（页面改版？）');
    return { ok: false };
  }
  // 带校验的点击（仓库统一口径）：校验坐标上确实是目标 radio → 点 → until=选中标记回读；
  // 校验不过（浮层遮挡等）→ 退 DOM click → 再 until。标记读不到就如实 unverified，不谎报。
  const res = await clickVerified(page, {
    locate: async () => {
      const st = await readVisibilityState(page);
      const t = st.find((x) => x.text === label);
      return t && t.w > 0 ? { x: t.x, y: t.y, w: t.w, h: t.h } : null; // 中心点口径（center:true）
    },
    want: { texts: [label], cls: 'byte-radio', contains: true },
    center: true,
    settleMs: 300,
    untilMs: 2500,
    label: `谁可以看=${label}`,
    until: async () => {
      const st = await readVisibilityState(page);
      const t = st.find((x) => x.text === label);
      return Boolean(t && t.checked);
    },
    fallback: {
      dom: () =>
        page.evaluate((t) => {
          const visible = (el) => el && el.offsetParent !== null;
          const lab = [...document.querySelectorAll('label.byte-radio')].find(
            (l) =>
              visible(l) &&
              [...l.querySelectorAll('*')].some((el) => el.childElementCount === 0 && (el.textContent || '').trim() === t)
          );
          if (lab) (lab.querySelector('input[type="radio"]') || lab).click();
        }, label),
    },
    log: (_tag, msg) => log(STEP, msg),
  }).catch(() => ({ ok: false, found: false, why: 'click_error' }));
  await humanDelay(300, 600, STEP);
  const after = await readVisibilityState(page);
  const got = after.find((x) => x.text === label);
  if (got && got.checked) {
    if (fieldsReport) fieldsReport.applied('visibility', src, want, label, 'clicked_and_verified');
    return { ok: true };
  }
  if (fieldsReport) {
    fieldsReport.unverified(
      'visibility',
      src,
      want,
      `click_not_verified（${res.why || '点后选中标记仍读不到'} —— 平台未在 DOM 落标记或点击未生效，如实上报不谎报 applied）`
    );
  }
  return { ok: false };
}

/** 读标题框（含平台预填的文件名脏值） */
export function readTitleState(page) {
  return page
    .evaluate((sels) => {
      for (const sel of sels) {
        const el = document.querySelector(sel);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        return {
          found: true,
          sel,
          value: String(el.value ?? '').trim(),
          ph: String(el.getAttribute('placeholder') || ''),
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
        };
      }
      return { found: false };
    }, TITLE_SELS)
    .catch(() => ({ found: false }));
}

/**
 * 显式覆盖标题（平台会预填文件名）+ 回读；不一致重试一次，仍不一致如实返回失败
 * （绝不留文件名脏值交给发布）。
 */
export async function setTitle(page, want, { warnFn = () => {} } = {}) {
  let st = await readTitleState(page);
  if (!st.found) return { ok: false, why: 'title_input_not_found', value: '' };
  if (st.value) warnFn(`标题框有平台预填值 ${JSON.stringify(st.value.slice(0, 40))}（上传文件名）→ 显式覆盖`);
  const sel = st.sel || TITLE_SELS[0];
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.fill(sel, String(want)).catch(() => {});
    await humanDelay(400, 700, STEP);
    const after = await readTitleState(page);
    if (after.found && after.value === String(want).trim()) {
      return { ok: true, value: after.value, prefill: st.value, truncated: false };
    }
    if (after.found && after.value) {
      // 平台按上限截断（探针：1～30 字）——值已进页面但不是原样
      warnFn(`标题读回 ${JSON.stringify(after.value)} ≠ 填入值（平台截断或改写）`);
      return { ok: false, why: 'title_readback_mismatch', value: after.value, prefill: st.value, truncated: true };
    }
  }
  const last = await readTitleState(page);
  return { ok: false, why: 'title_readback_mismatch', value: last.found ? last.value : '', prefill: st.value };
}

/** 填视频简介（可选）+ 回读 */
export async function setBody(page, want, { warnFn = () => {} } = {}) {
  const sel = BODY_SELS[0];
  const found = await page
    .evaluate((sels) => sels.some((s) => document.querySelector(s)), BODY_SELS)
    .catch(() => false);
  if (!found) return { ok: false, why: 'body_textarea_not_found' };
  await page.fill(sel, String(want)).catch(() => {});
  await humanDelay(300, 600, STEP);
  const got = await page
    .evaluate((s) => {
      const el = document.querySelector(s);
      return el ? String(el.value ?? '').trim() : '';
    }, sel)
    .catch(() => '');
  if (got === String(want).trim()) return { ok: true, value: got };
  warnFn(`简介读回 ${JSON.stringify(got.slice(0, 60))} ≠ 填入值（平台截断或改写）`);
  return { ok: false, why: 'body_readback_mismatch', value: got };
}

/** 只关「视频生成图文…额外收益」引导弹层（限定 .mp-func-guide-dismiss「我知道了」，不碰其它弹窗）。 */
function dismissGenerateGuide(page) {
  return page
    .evaluate(() => {
      const leaf = [...document.querySelectorAll('*')].find(
        (el) =>
          el.childElementCount === 0 &&
          (el.textContent || '').trim() === '我知道了' &&
          el.closest('.mp-func-guide-dismiss') &&
          el.getBoundingClientRect().width > 0
      );
      if (leaf) (leaf.closest('.mp-func-guide-dismiss').querySelector('span, div') || leaf).click();
    })
    .catch(() => {});
}

/** Wave 4C：话题（arco-input-tag；# 输入、Enter 确认、上限 10） */
export async function applyToutiaoVideoTags(page, wanted, { fieldsReport, srcOf = (f) => f, warnFn = () => {}, logFn = () => {} } = {}) {
  const readChips = () =>
    page
      .evaluate(() => ({
        chips: [...document.querySelectorAll('.hash-tag-editor .arco-tag-content')].map((e) => String(e.textContent || '').trim()),
        suffix: String(document.querySelector('.arco-input-tag-suffix')?.textContent || '').trim(),
      }))
      .catch(() => ({ chips: [], suffix: '' }));
  if (wanted === undefined || wanted === null || (Array.isArray(wanted) && wanted.length === 0)) {
    if (fieldsReport) fieldsReport.skippedUnset('tags', 'unset');
    return { ok: true, skipped: true };
  }
  // R19-A4：若上游误传入 tags 文件路径（.txt），读取文件逐行作为话题列表
  let rawItems = Array.isArray(wanted) ? wanted : [wanted];
  if (!Array.isArray(wanted) && typeof wanted === 'string' && /\.txt$/i.test(wanted.trim()) && fs.existsSync(wanted.trim())) {
    rawItems = fs.readFileSync(wanted.trim(), 'utf8').split(/\r?\n/);
  }
  const list = rawItems.map((t) => String(t || '').trim().replace(/^#+/, '')).filter(Boolean);
  if (!list.length) {
    if (fieldsReport) fieldsReport.skippedUnset('tags', 'unset');
    return { ok: true, skipped: true };
  }
  logFn(STEP, `准备添加话题（${list.length} 个）：${list.join('、')}`);
  if (list.length > 10) {
    warnFn(`话题超过上限 10 个（收到 ${list.length} 个）`);
    if (fieldsReport) fieldsReport.failed('tags', srcOf('tags'), list.join(','), null, 'tags_max_10_exceeded');
    return { ok: false, why: 'tags_max_10_exceeded' };
  }
  const cur = await readChips();
  const have = new Set(cur.chips.map((c) => c.replace(/^#+/, '')));
  const missing = list.filter((t) => !have.has(t));
  if (!missing.length) {
    logFn(STEP, `话题已全部存在，免填 ✓（${cur.chips.join('、')}）`);
    if (fieldsReport) fieldsReport.applied('tags', srcOf('tags'), list.join(','), cur.chips.join(','), 'already_at_target');
    return { ok: true, already: true, chips: cur.chips };
  }
  if (cur.chips.length + missing.length > 10) {
    warnFn(`已有 ${cur.chips.length} 个话题，再加 ${missing.length} 个会超上限 10`);
    if (fieldsReport) fieldsReport.failed('tags', srcOf('tags'), list.join(','), cur.chips.join(','), 'tags_capacity_exceeded');
    return { ok: false, why: 'tags_capacity_exceeded' };
  }
  for (const tag of missing) {
    const input = await page
      .evaluate(() => {
        const inp = document.querySelector('.form-item-hash_tag input.arco-input-tag-input, .hash-tag-editor input.arco-input-tag-input');
        if (!inp) return null;
        inp.scrollIntoView && inp.scrollIntoView({ block: 'center' });
        const r = inp.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
      })
      .catch(() => null);
    if (!input) {
      warnFn('未找到话题输入框（.form-item-hash_tag input.arco-input-tag-input）');
      if (fieldsReport) fieldsReport.unverified('tags', srcOf('tags'), list.join(','), 'tags_input_not_found');
      return { ok: false, why: 'tags_input_not_found' };
    }
    await clickVerified(page, {
      locate: async () => input,
      want: {},
      center: true,
      settleMs: 60,
      label: `聚焦话题输入框:${tag}`,
      log: (_t, m) => logFn(STEP, m),
    }).catch(() => {});
    await humanDelay(250, 500, STEP);
    if (typeof page.keyboard.insertText === 'function') await page.keyboard.insertText(tag).catch(() => {});
    else await page.keyboard.type(tag).catch(() => {});
    await humanDelay(700, 1200, STEP);
    await page.keyboard.press('Enter').catch(() => {});
    await humanDelay(500, 900, STEP);
    const afterOne = await readChips();
    if (!afterOne.chips.some((c) => c.replace(/^#+/, '') === tag)) {
      warnFn(`话题「${tag}」按 Enter 后未生成 chip（当前：${afterOne.chips.join('、') || '空'}）`);
      // 兜底清空输入，避免脏值影响后续话题
      await page.keyboard.press('Control+A').catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      if (fieldsReport) fieldsReport.unverified('tags', srcOf('tags'), tag, `tag_not_confirmed:${tag}`);
      return { ok: false, why: `tag_not_confirmed:${tag}` };
    }
    logFn(STEP, `话题 chip 已确认：#${tag}（${afterOne.suffix}）`);
  }
  const after = await readChips();
  const afterSet = new Set(after.chips.map((c) => c.replace(/^#+/, '')));
  const ok = list.every((t) => afterSet.has(t));
  if (ok) {
    logFn(STEP, `话题已添加并回读：${after.chips.join('、')}（${after.suffix}）`);
    if (fieldsReport) fieldsReport.applied('tags', srcOf('tags'), list.join(','), after.chips.join(','), 'typed_enter_verified');
    return { ok: true, chips: after.chips };
  }
  if (fieldsReport) fieldsReport.unverified('tags', srcOf('tags'), list.join(','), `tags_readback_mismatch:${after.chips.join(',')}`);
  return { ok: false, why: 'tags_readback_mismatch', chips: after.chips };
}

/** Wave 4C：定时发布取消式只读校验（仅在封面已设后点开弹窗，核对后只点“取消”） */
export async function verifyToutiaoVideoScheduleCancel(page, { fieldsReport, srcOf = (f) => f, warnFn = () => {}, logFn = () => {}, timeoutMs = 3000 } = {}) {
  const btn = await page
    .evaluate(() => {
      const b = document.querySelector('button.action-footer-btn.timer');
      if (!b) return null;
      b.scrollIntoView && b.scrollIntoView({ block: 'center' });
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })
    .catch(() => null);
  if (!btn) {
    if (fieldsReport) fieldsReport.unverified('schedule_at', srcOf('schedule_at'), 'set', 'timer_button_not_found');
    return { ok: false, why: 'timer_button_not_found' };
  }
  await clickVerified(page, {
    locate: async () => ({ x: btn.x, y: btn.y, w: Math.max(btn.w || 60, 20), h: Math.max(btn.h || 28, 20) }),
    want: {},
    center: true,
    settleMs: 60,
    label: '打开定时弹窗（只读核对后取消）',
    log: (_t, m) => logFn(STEP, m),
  }).catch(() => {});
  const deadline = Date.now() + timeoutMs;
  let info = null;
  while (Date.now() < deadline) {
    await sleep(150);
    info = await page
      .evaluate(() => {
        const m = document.querySelector('.byte-modal.common-timing-picker.video-publish-timer-picker');
        if (!m || m.getBoundingClientRect().width <= 0) return null;
        return {
          day: Boolean(m.querySelector('.day-select')),
          hour: Boolean(m.querySelector('.hour-select')),
          minute: Boolean(m.querySelector('.minute-select')),
          timerTime: String(m.querySelector('span.timer-time')?.textContent || '').trim(),
        };
      })
      .catch(() => null);
    if (info) break;
  }
  if (!info) {
    if (fieldsReport) fieldsReport.unverified('schedule_at', srcOf('schedule_at'), 'set', 'schedule_modal_not_opened（封面未上传或按钮门控）');
    return { ok: false, why: 'schedule_modal_not_opened' };
  }
  if (!info.day || !info.hour || !info.minute) {
    if (fieldsReport) fieldsReport.unverified('schedule_at', srcOf('schedule_at'), 'set', 'schedule_picker_controls_missing');
    return { ok: false, why: 'schedule_picker_controls_missing' };
  }
  const cancel = await page
    .evaluate(() => {
      const m = document.querySelector('.byte-modal.common-timing-picker.video-publish-timer-picker');
      const b = [...(m?.querySelectorAll('button') || [])].find((x) => String(x.textContent || '').trim() === '取消');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })
    .catch(() => null);
  if (!cancel) {
    if (fieldsReport) fieldsReport.unverified('schedule_at', srcOf('schedule_at'), 'set', 'schedule_cancel_button_not_found');
    return { ok: false, why: 'schedule_cancel_button_not_found' };
  }
  await clickVerified(page, {
    locate: async () => ({ x: cancel.x, y: cancel.y, w: Math.max(cancel.w || 60, 20), h: Math.max(cancel.h || 28, 20) }),
    want: {},
    center: true,
    settleMs: 60,
    label: '取消定时弹窗',
    log: (_t, m) => logFn(STEP, m),
  }).catch(() => {});
  await humanDelay(500, 900, STEP);
  const closed = await page
    .evaluate(() => ![...document.querySelectorAll('.byte-modal.common-timing-picker.video-publish-timer-picker')].some((m) => m.getBoundingClientRect().width > 0))
    .catch(() => false);
  if (!closed) {
    if (fieldsReport) fieldsReport.unverified('schedule_at', srcOf('schedule_at'), 'set', 'schedule_modal_not_closed');
    return { ok: false, why: 'schedule_modal_not_closed' };
  }
  logFn(STEP, `定时发布取消式只读校验通过（time=${info.timerTime || 'n/a'}）✓`);
  if (fieldsReport) fieldsReport.applied('schedule_at', srcOf('schedule_at'), 'set', 'verified_readonly', info.timerTime || 'verified_readonly');
  return { ok: true, timerTime: info.timerTime };
}

/** 上传 mp4（探针同款通道：隐藏 input 直接 setInputFiles）并等表单就绪。返回标题框预填值。 */
export async function uploadVideoAndAwaitForm(page, file, { timeoutMs = 180000 } = {}) {
  const inputReady = await waitFor(
    async () =>
      page
        .evaluate(() => {
          const inp = [...document.querySelectorAll('input[type="file"]')].find((i) =>
            /\.(mp4|mov|flv|avi|mkv|wmv)/i.test(String(i.getAttribute('accept') || ''))
          );
          if (!inp) return null;
          inp.setAttribute('data-op-video-input', '1');
          return 'input[data-op-video-input="1"]';
        })
        .catch(() => null),
    { timeout: 30000, interval: 800, step: STEP, hint: '视频上传 input 未找到（页面改版？）' }
  );
  if (!inputReady) throw new Error('找不到视频上传 input[type=file]（accept 含 .mp4）—— 页面改版，需人工');
  await page.setInputFiles(inputReady, [slash(file)]);
  log(STEP, `视频已提交上传：${path.basename(file)}`);
  // 引导弹层（「视频生成图文…我知道了」）：只关引导，不碰其它弹窗。
  // 弹层实际渲染常晚于上传提交（R12c O-A：首次关闭扑空、终态截图残留）→ 表单就绪后再补一次同款限定关闭。
  await dismissGenerateGuide(page);
  // 等表单就绪：标题框出现（探针：4s 视频 4s 就绪；大视频给足轮询窗）
  const formReady = await waitFor(
    async () =>
      page
        .evaluate((sels) => {
          for (const sel of sels) {
            const el = document.querySelector(sel);
            if (el && el.getBoundingClientRect().width > 0) return sel;
          }
          return null;
        }, TITLE_SELS)
        .catch(() => null),
    { timeout: timeoutMs, interval: 2000, step: STEP, hint: '上传后表单未就绪（转码慢或上传失败？）' }
  );
  if (!formReady) throw new Error('上传后表单未就绪（标题框未出现）—— 检查 ego lite 窗口里是否上传失败/转码中');
  await dismissGenerateGuide(page);
  const st = await readTitleState(page);
  return { prefill: st.found ? st.value : '' };
}

// ── 封面（R14-B 本地上传线；全部读数导出以便离线 mock DOM 测试）──────────────
// 探针证据：results/loop-r14/toutiao-video-cover-probe.md §1-§5 + §7（坑位清单 §7.4 全部照办：
// 最小面积叶入口 / 不挂 waitForFileChooser / accept 正则不写死 image/jpeg 开头 / 二级确认只认
// button.m-button.red / 红按钮出现后 ≈1s 再点 / 回读锚是 background-image 不是 img）。

/** 读封面表单区现状（入口/已设态；.form-item-poster 随视频上传懒挂载，上传前不存在） */
export function readCoverEntry(page) {
  return page
    .evaluate(() => {
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const item = document.querySelector('.form-item-poster');
      if (!item) return { found: false };
      // 「上传封面」可见文本命中里取**面积最小者**：同文案的 574px 宽容器中心点落在编辑器框外，
      // 按它点必落空（探针 run1 复现）——必须叶子级定位。
      let trigger = null;
      for (const el of [...item.querySelectorAll('*')]) {
        if (el.childElementCount !== 0 || (el.textContent || '').trim() !== '上传封面' || !visible(el)) continue;
        const r = el.getBoundingClientRect();
        if (!trigger || r.width * r.height < trigger.w * trigger.h) {
          trigger = { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
        }
      }
      if (!trigger) {
        const t = item.querySelector('.fake-upload-trigger');
        if (t && visible(t)) {
          const r = t.getBoundingClientRect();
          trigger = { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
        }
      }
      const bg = item.querySelector('.bg');
      const hasBg = Boolean(bg) && /background-image/.test(String(bg.getAttribute('style') || ''));
      const alreadyApplied = Boolean(item.querySelector('.xigua-image-modify')) && hasBg;
      return { found: true, trigger, hasBg, alreadyApplied };
    })
    .catch(() => ({ found: false }));
}

/**
 * 读封面弹层现状（tab / 懒挂载 input / 编辑器 / 二级确认红按钮 / 开着的弹层数）。
 * 所有定位只认探针实拍的结构锚，不按文案全页搜「确定」（坑位4：会误抓编辑器 btn-sure）。
 */
export function readCoverDialog(page) {
  return page
    .evaluate(() => {
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const center = (el) => {
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
      };
      const dialogs = [...document.querySelectorAll('.m-xigua-dialog')].filter(visible);
      // 弹层顶类：编辑器形态时平台在顶层追加 xigua-image-editor-core
      const top = dialogs.find((d) => /m-poster-upgrade|xigua-image-editor-core/.test(String(d.className || ''))) || dialogs[0] || null;
      const topCls = top ? String(top.className || '') : '';
      // 「本地上传」tab：UL.header 里的 LI（文案全等；不是 A/button）
      let localTab = null;
      if (top) {
        const li = [...top.querySelectorAll('li')].find(
          (el) => (el.textContent || '').trim() === '本地上传' && visible(el)
        );
        if (li) localTab = center(li);
      }
      // 懒挂载 input：点「本地上传」前不存在；accept 以 image/jpg 开头（非标准排序，正则别写死）
      let lazyInput = null;
      const inp = [...document.querySelectorAll('input[type="file"]')].find((i) =>
        /image\//i.test(String(i.getAttribute('accept') || ''))
      );
      if (inp) {
        inp.setAttribute('data-op-cover-input', '1');
        lazyInput = 'input[data-op-cover-input="1"]';
      }
      // 编辑器形态 + 「确定」按钮（btn-l btn-sure；不碰模版/贴纸/保存为模板/重选封面）
      const editorOpen = /xigua-image-editor-core/.test(topCls);
      let sureBtn = null;
      const sure = dialogs.map((d) => [...d.querySelectorAll('button.btn-l.btn-sure')]).flat().find(visible);
      if (sure) sureBtn = center(sure);
      // 二级确认红按钮：button.m-button.red 且文案=确定（探针 run9 一发命中的口径；优先 .m-dialog-edit 内）
      let redConfirm = null;
      const reds = dialogs
        .map((d) => [...d.querySelectorAll('button.m-button.red')])
        .flat()
        .filter((b) => visible(b) && (b.textContent || '').trim() === '确定');
      const red = reds.find((b) => b.closest('.m-dialog-edit')) || reds[0] || null;
      if (red) redConfirm = center(red);
      // 闭合复核口径：任一 w>200 的 .m-xigua-dialog 仍在 = 弹层没关干净
      const openBig = dialogs.filter((d) => d.getBoundingClientRect().width > 200).length;
      return { dialogCount: dialogs.length, topCls, editorOpen, localTab, lazyInput, sureBtn, redConfirm, openBig };
    })
    .catch(() => null);
}

/** 读封面写回表单态：.bg[style*=background-image]（blob 停留）+ .xigua-image-modify（编辑/替换） */
export function readCoverApplied(page) {
  return page
    .evaluate(() => {
      const item = document.querySelector('.form-item-poster');
      if (!item) return { found: false };
      const bg = item.querySelector('.bg');
      const style = bg ? String(bg.getAttribute('style') || '') : '';
      // 回读锚是 background-image **不是 <img>**（探针 §5：img 嗅探会误判「未写回」）；
      // 表单态 src 停在 blob:，绝不等 http URL。
      const hasBg = /background-image/.test(style) && /url\(/.test(style);
      const modify = Boolean(item.querySelector('.xigua-image-modify'));
      return { found: true, hasBg, modify, applied: hasBg && modify };
    })
    .catch(() => null);
}

/**
 * 设封面（可选字段；弹层内完成全部选择，4 个点击全部 clickVerified）：
 *   入口（最小面积叶）→ 本地上传 tab → setInputFiles（懒挂载 input 直传，**绝不挂
 *   waitForFileChooser**）→ 编辑器 btn-sure → 二级确认 button.m-button.red（出现后 ≈1s 再点，
 *   点后复核双弹层闭合，没关干净重定位补点一次）→ 回读 bg_applied。
 * 失败分支如实 failed/unverified + 截图，不重试硬闯（同驱动既有口径）。
 */
/** 轻量读取 PNG/JPEG 封面像素宽高（Wave 2E-1 诊断：小图如 160×90 会被头条封面编辑器静默拒绝）。 */
export function probeCoverDimensions(filePath) {
  try {
    const buf = fs.readFileSync(filePath);
    if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), format: 'png' };
    }
    if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let off = 2;
      while (off + 9 < buf.length) {
        if (buf[off] !== 0xff) { off++; continue; }
        const marker = buf[off + 1];
        const segLen = buf.readUInt16BE(off + 2);
        if (marker >= 0xc0 && marker <= 0xc3 && off + 9 <= buf.length) {
          return { width: buf.readUInt16BE(off + 7), height: buf.readUInt16BE(off + 5), format: 'jpeg' };
        }
        if (segLen < 2) break;
        off += 2 + segLen;
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

export async function setCover(page, coverFile, { fieldsReport, srcOf, warnFn = () => {}, logFn = () => {} } = {}) {
  const src = srcOf('cover');
  const label = path.basename(coverFile);
  const dims = probeCoverDimensions(coverFile);
  const tinyHint = dims && (dims.width < 320 || dims.height < 180)
    ? `cover_too_small_hint（${dims.width}x${dims.height} 过小，头条视频封面编辑器可能静默拒绝，建议 ≥1280x720）`
    : '';
  if (tinyHint) {
    warnFn(STEP, `⚠ ${label} ${tinyHint}`);
  }
  const entry = await readCoverEntry(page);
  if (!entry.found) {
    fieldsReport?.failed('cover', src, label, null, 'cover_form_item_not_found（.form-item-poster 不存在——视频未上传成功？）');
    return { ok: false, why: 'cover_form_item_not_found' };
  }
  if (entry.alreadyApplied) {
    fieldsReport?.applied('cover', src, label, label, 'already_applied（bg+编辑/替换 已在表单态，免点留证）');
    return { ok: true, already: true };
  }
  // 格式守卫：懒挂载 input accept = image/jpg,image/jpeg,image/png,image/x-png,image/webp
  const ext = path.extname(coverFile).replace(/^\./, '').toLowerCase();
  if (!['jpg', 'jpeg', 'png', 'webp'].includes(ext)) {
    fieldsReport?.failed('cover', src, label, null, `unsupported_cover_format: .${ext}（平台 input 只收 jpg/jpeg/png/webp）`);
    return { ok: false, why: 'unsupported_cover_format' };
  }
  const scrollCover = () =>
    page
      .evaluate(() => {
        const el = document.querySelector('.form-item-poster');
        if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' });
      })
      .catch(() => {});
  const coverLog = (_tag, msg) => logFn(STEP, msg);

  // ① 入口：最小面积叶「上传封面」→ clickVerified，until=弹层出现
  const entryClick = await clickVerified(page, {
    locate: async () => {
      const st = await readCoverEntry(page);
      return st.found && st.trigger ? st.trigger : null; // 中心点口径（center:true）
    },
    scroll: scrollCover,
    want: { texts: ['上传封面'], cls: 'fake-upload-trigger' },
    center: true,
    settleMs: 400,
    untilMs: 10000,
    label: '上传封面入口',
    until: async () => {
      const d = await readCoverDialog(page);
      return Boolean(d && d.dialogCount > 0);
    },
    fallback: {
      dom: () =>
        page.evaluate(() => {
          const visible = (el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const item = document.querySelector('.form-item-poster');
          if (!item) return;
          const leaves = [...item.querySelectorAll('*')].filter(
            (el) => el.childElementCount === 0 && (el.textContent || '').trim() === '上传封面' && visible(el)
          );
          if (!leaves.length) return;
          leaves.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
          const el = leaves[0].closest('.fake-upload-trigger') || leaves[0];
          el.click();
        }),
    },
    log: coverLog,
  }).catch(() => ({ ok: false, found: false, why: 'click_error' }));
  let dlg = await readCoverDialog(page);
  if (!dlg || dlg.dialogCount === 0) {
    const shotPath = await shot(page, `toutiao-video-${Date.now()}-cover-entry`);
    fieldsReport?.failed('cover', src, label, null, `cover_dialog_not_opened（${entryClick.why || '点后弹层未出现'}）截图=${shotPath}`);
    return { ok: false, why: 'cover_dialog_not_opened', shot: shotPath };
  }

  // ② 「本地上传」tab：不弹 chooser（坑位2：绝不挂 waitForFileChooser），until=懒挂载 input 出现
  await clickVerified(page, {
    locate: async () => {
      const d = await readCoverDialog(page);
      return d && d.localTab ? d.localTab : null;
    },
    want: { texts: ['本地上传'], cls: 'm-xigua-dialog' },
    center: true,
    settleMs: 300,
    untilMs: 8000,
    label: '封面弹层-本地上传',
    until: async () => {
      const d = await readCoverDialog(page);
      return Boolean(d && d.lazyInput);
    },
    fallback: {
      dom: () =>
        page.evaluate(() => {
          const visible = (el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const dlgEl = [...document.querySelectorAll('.m-xigua-dialog')].find(visible);
          if (!dlgEl) return;
          const li = [...dlgEl.querySelectorAll('li')].find((el) => (el.textContent || '').trim() === '本地上传');
          if (li) li.click();
        }),
    },
    log: coverLog,
  }).catch(() => ({ ok: false, found: false, why: 'click_error' }));
  dlg = await readCoverDialog(page);
  if (!dlg || !dlg.lazyInput) {
    const shotPath = await shot(page, `toutiao-video-${Date.now()}-cover-input`);
    fieldsReport?.failed('cover', src, label, null, `cover_lazy_input_not_mounted（点「本地上传」后 file input 未挂载）截图=${shotPath}`);
    return { ok: false, why: 'cover_lazy_input_not_mounted', shot: shotPath };
  }
  // ③ 懒挂载 input 直传（探针同款通道；点「本地上传」前 input 不存在，见坑位3）
  await page.setInputFiles(dlg.lazyInput, [slash(coverFile)]);
  logFn(STEP, `封面已提交上传：${label}`);

  // ④ 编辑器（xigua-image-editor-core + btn-sure）出现后点「确定」
  const editor = await waitFor(
    async () => {
      const d = await readCoverDialog(page);
      return d && d.editorOpen && d.sureBtn ? d : null;
    },
    { timeout: 15000, interval: 600, step: STEP, hint: '封面编辑器未出现（xigua-image-editor-core / btn-sure）—— 上传失败或页面改版？' }
  ).catch(() => null);
  if (!editor) {
    const shotPath = await shot(page, `toutiao-video-${Date.now()}-cover-editor`);
    const detail = tinyHint ? `setInputFiles 后编辑器未出现；${tinyHint}` : 'setInputFiles 后编辑器未出现';
    fieldsReport?.failed('cover', src, label, null, `cover_editor_not_opened（${detail}）截图=${shotPath}`);
    return { ok: false, why: 'cover_editor_not_opened', shot: shotPath, ...(tinyHint ? { hint: tinyHint } : {}) };
  }
  await clickVerified(page, {
    locate: async () => {
      const d = await readCoverDialog(page);
      return d && d.sureBtn ? d.sureBtn : null;
    },
    want: { texts: ['确定'], cls: 'btn-sure' },
    center: true,
    settleMs: 300,
    untilMs: 8000,
    label: '封面编辑器-确定',
    until: async () => {
      const d = await readCoverDialog(page);
      return Boolean(d && d.redConfirm);
    },
    fallback: {
      dom: () =>
        page.evaluate(() => {
          const visible = (el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const b = [...document.querySelectorAll('button.btn-l.btn-sure')].find(visible);
          if (b) b.click();
        }),
    },
    log: coverLog,
  }).catch(() => ({ ok: false, found: false, why: 'click_error' }));
  dlg = await readCoverDialog(page);
  if (!dlg || !dlg.redConfirm) {
    const shotPath = await shot(page, `toutiao-video-${Date.now()}-cover-confirm`);
    fieldsReport?.failed('cover', src, label, null, `cover_second_confirm_not_shown（编辑器确定后二级确认未出现）截图=${shotPath}`);
    return { ok: false, why: 'cover_second_confirm_not_shown', shot: shotPath };
  }

  // ⑤ 二级确认：唯一红按钮（坑位4：.m-dialog-edit 全屏包裹层，禁文案最小面积定位）；
  //    弹层挂载动画期间点击不生效（坑位5）→ 出现后 ≈1s 再点，点后必须复核闭合。
  const clickRed = (untilMs, label_) =>
    clickVerified(page, {
      locate: async () => {
        const d = await readCoverDialog(page);
        return d && d.redConfirm ? d.redConfirm : null;
      },
      want: { texts: ['确定'], cls: 'red' },
      center: true,
      settleMs: 300,
      untilMs,
      label: label_,
      until: async () => {
        const d = await readCoverDialog(page);
        return Boolean(d) && d.openBig === 0 && !d.redConfirm;
      },
      fallback: {
        dom: () =>
          page.evaluate(() => {
            const visible = (el) => {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            };
            const reds = [...document.querySelectorAll('button.m-button.red')].filter(
              (b) => visible(b) && (b.textContent || '').trim() === '确定'
            );
            const red = reds.find((b) => b.closest('.m-dialog-edit')) || reds[0];
            if (red) red.click();
          }),
      },
      log: coverLog,
    }).catch(() => ({ ok: false, found: false, why: 'click_error' }));
  await humanDelay(900, 1300, STEP);
  await clickRed(15000, '封面二级确认-确定');
  let closed = await readCoverDialog(page);
  if (closed && (closed.openBig > 0 || closed.redConfirm)) {
    logFn(STEP, '封面弹层未关干净 → 重定位红按钮补点一次');
    await humanDelay(800, 1200, STEP);
    await clickRed(10000, '封面二级确认-确定（补点）');
    closed = await readCoverDialog(page);
  }
  if (closed && (closed.openBig > 0 || closed.redConfirm)) {
    const shotPath = await shot(page, `toutiao-video-${Date.now()}-cover-stuck`);
    fieldsReport?.unverified('cover', src, label, `cover_dialog_stuck（复核后弹层仍在：${closed.dialogCount} 个，w>200 的 ${closed.openBig} 个）截图=${shotPath}`);
    return { ok: false, why: 'cover_dialog_stuck', shot: shotPath };
  }

  // ⑥ 回读（坑位6：background-image 非 <img>，blob 停留不换 CDN）
  const applied = await waitFor(
    async () => {
      const st = await readCoverApplied(page);
      return st && st.applied ? st : null;
    },
    { timeout: 8000, interval: 500, step: STEP, hint: '封面写回表单态未读到（.bg background-image / .xigua-image-modify）' }
  ).catch(() => null);
  if (applied) {
    fieldsReport?.applied('cover', src, label, label, 'bg_applied（.bg[style*=background-image] + .xigua-image-modify 表单态回读）');
    return { ok: true };
  }
  const shotPath = await shot(page, `toutiao-video-${Date.now()}-cover-readback`);
  fieldsReport?.unverified('cover', src, label, `cover_readback_missing（弹层已闭但表单回读锚未出现，如实不谎报）截图=${shotPath}`);
  return { ok: false, why: 'cover_readback_missing', shot: shotPath };
}

/**
 * Wave 5B — 头条视频合集（.video-form-item.form-item-collection「选择合集」）。
 * 严格 skip-unset；未命中如实返回 collection_not_found 并干净关闭弹窗。
 */
export async function setToutiaoVideoCollection(page, collection, { fieldsReport, srcOf = (f) => f, warnFn = () => {}, logFn = () => {} } = {}) {
  const want = String(collection || '').trim();
  if (!want) {
    if (fieldsReport) fieldsReport.skippedUnset('collection', 'unset');
    return { ok: true, skipped: true };
  }
  const trig = await page
    .evaluate(() => {
      const row = document.querySelector('.video-form-item.form-item-collection');
      if (!row) return null;
      const btn = row.querySelector('button, .byte-select, [role="button"]') || row;
      btn.scrollIntoView && btn.scrollIntoView({ block: 'center' });
      const r = btn.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
    })
    .catch(() => null);
  if (!trig) {
    warnFn('未找到头条视频合集控件（.video-form-item.form-item-collection）');
    if (fieldsReport) fieldsReport.unverified('collection', srcOf('collection'), want, 'collection_trigger_not_found');
    return { ok: false, why: 'collection_trigger_not_found', wanted: want };
  }
  await clickVerified(page, {
    locate: async () => trig,
    want: {},
    center: true,
    settleMs: 250,
    label: '打开头条视频合集选择器',
    log: (_t, m) => logFn(STEP, m),
  });
  await sleep(250);
  const opt = await page
    .evaluate((name) => {
      const scopes = [...document.querySelectorAll('.byte-modal-wrapper, .byte-select-popup, [role="listbox"], [role="dialog"]')].filter(
        (el) => el.getBoundingClientRect().width > 50
      );
      const root = scopes[scopes.length - 1] || document;
      const items = [...root.querySelectorAll('li, .byte-select-option, label, div, span')].filter((el) => {
        const t = (el.textContent || '').trim();
        const r = el.getBoundingClientRect();
        return t === name && r.width > 14 && r.height > 12;
      });
      if (!items.length) return null;
      items.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
      const r = items[0].getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
    }, want)
    .catch(() => null);
  if (!opt) {
    const cancel = await page
      .evaluate(() => {
        const m = document.querySelector('.byte-modal-wrapper, [role="dialog"]');
        if (!m) return null;
        const b = [...m.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '取消' && x.getBoundingClientRect().width > 10);
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
      })
      .catch(() => null);
    if (cancel) {
      await clickVerified(page, {
        locate: async () => cancel,
        want: { texts: ['取消'] },
        center: true,
        settleMs: 120,
        label: '取消关闭头条视频合集弹窗',
        log: (_t, m) => logFn(STEP, m),
      }).catch(() => {});
    } else {
      await page.keyboard?.press?.('Escape').catch(() => {});
    }
    warnFn(`合集列表中未找到「${want}」（已关闭弹窗，绝不猜）`);
    if (fieldsReport) fieldsReport.unverified('collection', srcOf('collection'), want, 'collection_not_found');
    return { ok: false, why: 'collection_not_found', wanted: want };
  }
  await clickVerified(page, {
    locate: async () => opt,
    want: {},
    center: true,
    settleMs: 180,
    label: `选择头条视频合集:${want}`,
    log: (_t, m) => logFn(STEP, m),
  });
  const okBtn = await page
    .evaluate(() => {
      const m = document.querySelector('.byte-modal-wrapper, [role="dialog"]');
      if (!m) return null;
      const b = [...m.querySelectorAll('button')].find((x) => /^(确定|确认)$/.test((x.textContent || '').trim()) && !x.disabled && x.getBoundingClientRect().width > 10);
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
    })
    .catch(() => null);
  if (okBtn) {
    await clickVerified(page, {
      locate: async () => okBtn,
      want: {},
      center: true,
      settleMs: 200,
      label: '确认头条视频合集',
      log: (_t, m) => logFn(STEP, m),
    });
  }
  logFn(STEP, `头条视频合集已选「${want}」✓`);
  if (fieldsReport) fieldsReport.applied('collection', srcOf('collection'), want, want);
  return { ok: true, actual: want };
}

/**
 * 封面入口（主流程用）：给了资产走 setCover；没给 → 维持平台默认抽帧交人工（skipped_unset 留痕，
 * 页面「* 封面」必填星标提醒人工发布前确认）。文件存在性已在物料准备处硬校验。
 */
export async function applyCover(page, coverFile, { fieldsReport, srcOf, warnFn = () => {}, logFn = () => {} } = {}) {
  if (!coverFile) {
    const st = await readCoverEntry(page).catch(() => null);
    if (st && st.found) {
      warnFn('未给封面资产 → 维持平台默认（自动抽帧）；页面「* 封面」带必填星标，发布前请人工确认封面');
      fieldsReport?.skippedUnset('cover', 'unset');
    }
    return { ok: false, skipped: true };
  }
  return setCover(page, coverFile, { fieldsReport, srcOf, warnFn, logFn });
}

// ── 主流程 ────────────────────────────────────────────────────────────────
// ⚠ 导入即跑是平台脚本的惯例；验证脚本先置 globalThis.__OP_NO_AUTORUN = true → 这里只导函数、不跑填单

(globalThis.__OP_NO_AUTORUN ? null : runDriver(async () => {
  // 自动化闸门：平台脚本开头必须调。头条在平台表里的 key 是 toutiao-article（同账号同登录态）
  assertAutoAllowed('toutiao-article');

  const args = readArgs();
  const job = loadDriverJob({ opArgs: args });
  if (job) {
    if (!args.source) args.source = job.source_id;
    if (!args.contentKey && !args['content-key']) args.contentKey = job.content_key;
    if (!args.delivery) args.delivery = job.delivery_id;
    if (!args.slot) args.slot = job.slot;
    if (!args.video && job.assets?.video?.path) args.video = job.assets.video.path;
    if (args.bodyFile === undefined && job.fields?.body_file !== undefined) {
      const bf = job.fields.body_file;
      args.bodyFile = path.isAbsolute(bf) ? bf : path.join(path.dirname(path.dirname(job.job_file)), bf);
    }
    if (args.title === undefined && job.fields?.title !== undefined) args.title = job.fields.title ?? '';
    if (args.declarations === undefined && job.fields?.declarations !== undefined) args.declarations = job.fields.declarations;
    if (args.visibility === undefined && job.fields?.visibility !== undefined) args.visibility = job.fields.visibility;
    if (args.tags === undefined && job.fields?.tags !== undefined) args.tags = job.fields.tags;
    if (args.scheduleAt === undefined && job.fields?.schedule_at !== undefined) args.scheduleAt = job.fields.schedule_at;
    if (args.collection === undefined && job.fields?.collection !== undefined) args.collection = job.fields.collection;
    if (args.cover === undefined && job.fields?.cover) {
      const cf = String(job.fields.cover);
      args.cover = path.isAbsolute(cf) ? cf : path.join(path.dirname(path.dirname(job.job_file)), cf);
    }
  }
  const fieldsReport = createFieldsReport(job?.field_sources, job?.required_fields, job?.provided_fields);
  const srcOf = (f) => fieldSourceOf(job?.field_sources, f, f === 'cover' ? args.cover : undefined);
  const risks = [];

  // ── 防重复发布闸门（开浏览器/上传之前）─────────────────────────────
  const source = requireArg(args, 'source', '源 id');
  const contentKey = args.contentKey || args['content-key'];
  if (!contentKey) throw new Error('[args] 缺少必填参数 contentKey（期目录名#业务线）');
  assertNotRepeated({
    source,
    contentKey,
    platform: args.slot || 'toutiao-video',
    delivery: args.delivery,
    allowRepeat: allowRepeatFlag(args),
    stage: 'fill',
  });
  log(STEP, `防重复检查通过（source=${source}, content_key=${contentKey}）`);
  const pending = handoffPending(args.delivery, args.slot || 'toutiao-video', source);
  if (pending && !allowRepeatFlag(args)) {
    throw new Error(
      `[交割护栏] 这条内容在头条视频**已交割**（台账 status=${pending.status}${pending.url ? ' ' + pending.url : ''}），` +
        `不能重新填单。确需重发请显式传 allowRepeat=true。`
    );
  }
  if (pending) warn(STEP, `已交割过（status=${pending.status}），但指定了 allowRepeat=true，继续重填`);

  // ── 1. 物料准备 ───────────────────────────────────────────────────────
  const videoFile = abs(requireArg(args, 'video', 'mp4 视频文件'));
  if (!fs.existsSync(videoFile)) throw new Error(`视频文件不存在：${videoFile}`);
  const title = String(args.title ?? '').trim();
  if (!title) {
    // 平台会预填文件名当标题 → 必须显式给标题，绝不留脏值
    throw new Error('[args] 缺少必填参数 title（平台上传后会自动预填**文件名**当标题，必须显式覆盖）');
  }
  const bodyFile = args.bodyFile ? abs(String(args.bodyFile)) : '';
  let bodyText = '';
  if (bodyFile) {
    if (!fs.existsSync(bodyFile)) throw new Error(`简介文件不存在：${bodyFile}`);
    bodyText = fs.readFileSync(bodyFile, 'utf-8').trim().replace(/\r\n/g, '\n').replace(/\n{2,}/g, '\n');
    materialGuard(bodyText, { step: STEP });
    if ([...bodyText].length > BODY_MAX) {
      warn(STEP, `简介 ${[...bodyText].length} 字 > 平台上限 ${BODY_MAX} 字（计数器 0/400）—— 仍尝试填写，读回被截断将如实报 failed`);
    }
  }
  const declarations = args.declarations !== undefined ? args.declarations : job?.fields?.declarations;
  const visibility = args.visibility !== undefined ? args.visibility : job?.fields?.visibility;
  const tagsWanted = args.tags !== undefined ? args.tags : job?.fields?.tags;
  const scheduleWanted = args.scheduleAt !== undefined ? args.scheduleAt : job?.fields?.schedule_at;
  const collectionWanted = args.collection !== undefined ? args.collection : job?.fields?.collection;
  // 封面（R14-B 起 optional）：args.cover（publish-all 把投递单 covers[0] 落到这）/ bundle fields.cover 均可
  const coverFile = args.cover ? abs(String(args.cover)) : '';
  if (coverFile && !fs.existsSync(coverFile)) {
    // 与其它视频线同口径：列了路径文件却不在 = 硬错（preflight 同款），不烧到弹层里才失败
    throw new Error(`封面文件不存在：${coverFile}`);
  }
  const handoff = args.handoff !== false;
  if (args.autoPublish !== undefined && Boolean(args.autoPublish)) {
    // 本线 schema endpoints 只有 handoff（live 通路未验证前不开自动发布）—— 双保险在这里也拦
    warn(STEP, 'toutiao.video 尚未打通 auto_publish（schema endpoints 只有 handoff）→ 忽略 autoPublish，停在「发布」前');
  }

  const videoMB = fs.statSync(videoFile).size / (1024 * 1024);
  log(
    STEP,
    `物料就绪：视频 ${videoMB.toFixed(1)}MB + 标题「${title}」` +
      (bodyText ? ` + 简介 ${[...bodyText].length} 字` : '') +
      (Array.isArray(declarations) && declarations.length ? ` + 声明 ${declarations.join('、')}` : '') +
      (visibility ? ` + 谁可以看=${visibility}` : '') +
      (coverFile ? ` + 封面 ${path.basename(coverFile)}` : '')
  );

  // ── 2. 空间 + 新页 ───────────────────────────────────────────────────
  let spaceName = args.space || `${cfg.spacePrefix()}-toutiao-video`;
  const task = await openSpaceAuto(spaceName, { spaceId: args.spaceId });
  spaceName = String(task.name || spaceName);
  log(STEP, `spaceId=${task.spaceId}（独立空间，可与其他平台并行）`);
  const page = await task.newPage();
  log(STEP, `另开新页 ${page.label}`);

  // ── 3. 打开上传页 + 登录检测 ────────────────────────────────────────
  await page.goto(UPLOAD_URL, { timeout: 60000 });
  const url = await page.url();
  if (/login|signin|passport/i.test(url)) {
    throw new Error(
      `头条号未登录（跳到 ${url}）\n请在 ego lite 窗口里手动登录后重跑 —— 本脚本**不会**自动登录，也不会过验证码/2FA。`
    );
  }

  // ── 4. 上传 + 等表单就绪 ────────────────────────────────────────────
  const uploaded = await uploadVideoAndAwaitForm(page, videoFile);
  if (uploaded.prefill) {
    log(STEP, `平台已预填标题（文件名）：${JSON.stringify(uploaded.prefill)} → 将显式覆盖`);
  }
  markSideEffect('draft');

  // ── 5. 标题（必填，显式覆盖预填 + 回读）────────────────────────────
  const titleRes = await setTitle(page, title, { warnFn: (m) => warn(STEP, m) });
  if (titleRes.ok) {
    log(STEP, `标题已覆盖并回读一致 ✓（${titleRes.truncated ? '' : '原样'}${titleRes.prefill ? `，覆盖预填值 ${JSON.stringify(titleRes.prefill.slice(0, 30))}` : ''}）`);
    fieldsReport.applied('title', srcOf('title'), title, titleRes.value, titleRes.prefill ? 'prefill_overwritten+readback' : 'readback');
  } else {
    warn(STEP, `标题没落成原样（${titleRes.why}，读回 ${JSON.stringify(String(titleRes.value || '').slice(0, 40))}）—— 请人工核对页面标题`);
    fieldsReport.failed('title', srcOf('title'), title, titleRes.value || null, titleRes.why || 'title_not_set');
  }

  // ── 6. 简介（可选）──────────────────────────────────────────────────
  if (bodyText) {
    const bodyRes = await setBody(page, bodyText, { warnFn: (m) => warn(STEP, m) });
    if (bodyRes.ok) {
      log(STEP, '简介已填并回读一致 ✓');
      fieldsReport.applied('body_file', srcOf('body_file'), [...bodyText].length, [...bodyRes.value].length, 'readback');
    } else {
      warn(STEP, `简介没落成原样（${bodyRes.why}）—— 请人工核对`);
      fieldsReport.failed('body_file', srcOf('body_file'), [...bodyText].length, bodyRes.value ? [...bodyRes.value].length : null, bodyRes.why);
    }
  } else {
    const has = await page.evaluate((sels) => sels.some((s) => document.querySelector(s)), BODY_SELS).catch(() => false);
    if (has) fieldsReport.skippedUnset('body_file', 'unset');
  }

  // ── 7. 作品声明（7 枚举，逐项勾选 + 回读）──────────────────────────
  const declRes = await applyDeclarations(page, declarations, {
    fieldsReport,
    srcOf,
    warnFn: (m) => warn(STEP, m),
    logFn: (_t, m) => log(STEP, m),
  });
  if (declRes.applied.length) log(STEP, `作品声明已勾：${declRes.applied.join('、')} ✓`);
  if (declRes.unconfirmed.length) warn(STEP, `作品声明未确认：${declRes.unconfirmed.join('、')} —— 请人工核对`);

  // ── 8. 谁可以看（public 免点 / 其余点选 + 复核）────────────────────
  const visRes = await applyVisibility(page, visibility, {
    fieldsReport,
    srcOf,
    warnFn: (m) => warn(STEP, m),
  });
  if (visRes.ok) log(STEP, visibility ? `谁可以看=${visibility} 已处理 ✓` : '谁可以看未给值 → 保持平台默认（公开）');

  // ── 9. 封面（可选：弹层四点击 + blob 回读；R14-B 本地上传线）──────────
  const coverRes = await applyCover(page, coverFile, {
    fieldsReport,
    srcOf,
    warnFn: (m) => warn(STEP, m),
    logFn: (_step, msg) => log(STEP, msg),
  });
  if (coverRes.ok) {
    log(STEP, `封面已设 ✓${coverRes.already ? '（已在表单态，免点）' : '（弹层四点击 + bg 回读）'}`);
  } else if (!coverRes.skipped) {
    warn(STEP, `封面没落成（${coverRes.why}）—— 请人工在页面核对/补选封面${coverRes.shot ? `，截图 ${coverRes.shot}` : ''}`);
  }

  // ── 9.5 话题（Wave 4C：arco-input-tag，Enter 确认，最多 10 个）──────
  await applyToutiaoVideoTags(page, tagsWanted, {
    fieldsReport,
    srcOf,
    warnFn: (m) => warn(STEP, m),
    logFn: (_step, msg) => log(STEP, msg),
  });

  // ── 9.6 定时发布：**已挪到第 11 步之后**（真填写要留下打开的定时弹窗，不能挡着后面的合集点击）──

  // ── 10. 「生成图文」只读观察（激励类，绝不能写）────────────────────
  const gen = await page
    .evaluate(() => {
      const visible = (el) => el && el.offsetParent !== null;
      const lab = [...document.querySelectorAll('label.byte-checkbox')].find((l) => {
        const t = (l.textContent || '').trim();
        return /生成图文/.test(t) && t.length <= 16 && visible(l);
      });
      if (!lab) return { found: false };
      const inp = lab.querySelector('input[type="checkbox"]');
      return { found: true, checked: Boolean((inp && inp.checked) || /checked/i.test(String(lab.className || ''))) };
    })
    .catch(() => ({ found: false }));
  if (gen.found && gen.checked) {
    warn(STEP, '⚠「生成图文」为**勾选态**（只读红线项，驱动绝不写）—— 发布前请人工确认取消');
    risks.push(risk('blocker', 'forbidden_toggle_checked', 'generate_article', '「生成图文」出现勾选态（激励类只读项）—— 人工确认后再发'));
  } else if (gen.found) {
    log(STEP, '「生成图文」保持未勾（只读红线项，未触碰）✓');
  }

  // ── 11. 合集（Wave 5B 显式传值才动）+ 扩展链接只读告警 ──────────────
  if (collectionWanted !== undefined && String(collectionWanted).trim() !== '') {
    await setToutiaoVideoCollection(page, collectionWanted, {
      fieldsReport,
      srcOf,
      warnFn: (m) => warn(STEP, m),
      logFn: (_step, msg) => log(STEP, msg),
    });
  } else {
    fieldsReport.skippedUnset('collection', 'unset');
  }
  const biz = await page
    .evaluate(() => {
      const visible = (el) => el && el.offsetParent !== null;
      const leaf = (t) =>
        [...document.querySelectorAll('*')].some(
          (el) => el.childElementCount === 0 && (el.textContent || '').trim() === t && visible(el)
        );
      return {
        expandLink: leaf('扩展链接'),
      };
    })
    .catch(() => ({ expandLink: false }));
  if (biz.expandLink) {
    warn(STEP, '检测到「扩展链接」入口 → 不碰（低价值 + 未探），保持平台默认');
    fieldsReport.skippedUnset('expand_link', 'unset');
  }

  // ── 11.5 定时发布（v2.7.0 W1-②：三分支；具体时刻 → 真填写 + 回读，**停在弹窗确认前**）──
  //    · 具体时刻字符串 → 真填写（选日/时/分 → 回读平台自己的时间显示）→ 弹窗留在页面上，交人工点确认
  //    · true / readonly_verify / verified_readonly → 旧版 cancel-only 只读校验
  //    · 缺省 / false → skip-unset（零触碰）
  const toutiaoSchedMode = classifyScheduleSpec(scheduleWanted).mode;
  if (toutiaoSchedMode === SCHEDULE_MODE.READONLY) {
    await verifyToutiaoVideoScheduleCancel(page, {
      fieldsReport,
      srcOf,
      warnFn: (m) => warn(STEP, m),
      logFn: (_step, msg) => log(STEP, msg),
    });
  } else if (toutiaoSchedMode === SCHEDULE_MODE.FILL) {
    const fr = await fillToutiaoSchedule(page, String(scheduleWanted), {
      kind: 'video',
      step: STEP,
      now: new Date(),
      minAheadMin: 120,
      maxAheadMin: 10080,
    });
    if (fr.ok) {
      log(
        STEP,
        `定时发布已选好「${fr.target}」并回读一致（${fr.minutesAhead} 分钟后）→ 弹窗确认按钮按红线未点，请人工点「定时发布」确认`
      );
      if (fieldsReport) fieldsReport.applied('schedule_at', srcOf('schedule_at'), fr.target, fr.value);
    } else {
      warn(STEP, `定时发布时间没设上：${fr.reason} —— 请人工在页面里设置（**不会降级为立即发布**）`);
      if (fieldsReport)
        fieldsReport.failed('schedule_at', srcOf('schedule_at'), fr.target || String(scheduleWanted), fr.value || null, fr.code || 'schedule_fill_failed');
    }
  } else {
    fieldsReport.skippedUnset('schedule_at', 'unset');
  }

  // ── 12. 契约：停在「发布」前 ────────────────────────────────────────
  const pub = await page
    .evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find(
        (b) => (b.textContent || '').trim() === '发布' && b.getBoundingClientRect().width > 0
      );
      if (!btn) return null;
      return { text: '发布', primary: /primary/.test(String(btn.className || '')), w: Math.round(btn.getBoundingClientRect().width) };
    })
    .catch(() => null);
  const shotPath = await shot(page, `toutiao-video-${Date.now()}-ready`);

  console.log('');
  console.log('════════════════════════════════════════');
  console.log('STATUS: 已停在「发布」前，等待用户人工点击');
  console.log(`  spaceId : ${task.spaceId}`);
  if (job?.receipt_file) {
    writeIntentAtomic(job.receipt_file.replace(/\.receipt\.json$/, '.intent.json'), {
      run_id: job.run_id,
      job_id: job.job_id,
      attempt: job.attempt,
      input_digest: job.input_digest,
      slot: args.slot || 'toutiao-video',
      endpoint: 'handoff',
      space_id: task.spaceId,
    });
  }
  result({ spaceId: task.spaceId, spaceName, status: 'ready' });
  console.log(`  space   : ${spaceName}`);
  console.log(`  截图    : ${shotPath}`);
  console.log('════════════════════════════════════════');
  log(STEP, `「${pub ? pub.text : '发布'}」按钮：${pub ? `存在（未点击，w=${pub.w}${pub.primary ? '，primary' : ''}）` : '未找到'}`);

  // 核验清单：逐字段回读 → assess() → 随结果文件落盘（本线 handoff-only，不接 commitPublish）
  const finish = createSlotFinisher({
    job,
    fieldsReport,
    risks,
    expectedFields: ['title', 'body_file', 'video', 'declarations', 'visibility', 'cover', 'tags', 'schedule_at', 'collection'],
    spaceId: task.spaceId,
    spaceName,
    record: () => {
      fieldsReport.applied('video', 'job', path.basename(videoFile), path.basename(videoFile));
    },
  });
  finish('ready', { handoff: true }, true);
  if (handoff) {
    await task.handOff();
    console.log('已交还浏览器控制权（task.handOff）。请在 ego lite 窗口里点「发布」。');
  }
  // **不调用 task.finish()** —— finish 会关掉页面，用户就点不到了。
}));
