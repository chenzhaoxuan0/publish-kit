// lib/slot-report.mjs — 每槽位核验清单 + 失败归类（纯函数）
//
// 一个槽位跑完后，人和编排层只需要回答三个问题：
//   1. 页面上填上了什么？
//   2. 什么没填上 / 填了但没核验？
//   3. 现在自动点发布安不安全？
// assess() 把驱动回读的逐字段结果（createFieldsReport）和风险规则合成一张清单；
// cleanForAuto 就是第 3 个问题的答案 —— commitPublish 只在它为 true 时才点。
// classifyFailure() 把驱动抛出的错误归成三类，决定编排层是重跑、回队列还是记失败。
//
// ⚠️ 不碰浏览器、不读写文件：ego 沙箱里的驱动和编排进程（06_tools）两边都要能加载。

import { scanForbidden } from './preflight.mjs';

/** 驱动显式上报的副作用等级（只升不降，见 bumpSideEffect） */
export const SIDE_EFFECTS = ['none', 'draft', 'material', 'publish_clicked'];

export const RISK_LEVELS = ['info', 'warn', 'blocker'];

// ── 风险条目 ──────────────────────────────────────────────────────────────

/** level：blocker = 自动发布不点，交人确认；warn = 照发，但清单里提醒；info = 仅记录。 */
export function risk(level, rule, field, message) {
  return { level, rule, field, message };
}

export function titleOverLimitRisk({ title, max, platform = '平台' }) {
  const n = [...String(title ?? '')].length;
  if (!Number(max) || n <= Number(max)) return null;
  return risk('blocker', 'title_over_limit', 'title', `标题 ${n} 字，超${platform}上限 ${max} 字 —— 平台会截断`);
}

export function bodyOverLimitRisk({ length, max, platform = '平台' }) {
  if (!Number(max) || Number(length) <= Number(max)) return null;
  return risk('blocker', 'body_over_limit', 'body', `正文 ${length} 字符，超${platform}上限 ${max}`);
}

/** 封面宽高比与平台要求的比例不符（传上去会被平台按自己的框硬裁）。容差 3%。 */
export function coverAspectRisk({ width, height, want, field = 'cover', platform = '平台' }) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*$/.exec(String(want || ''));
  if (!m || !(Number(width) > 0) || !(Number(height) > 0)) return null;
  const target = Number(m[1]) / Number(m[2]);
  if (Math.abs(Number(width) / Number(height) / target - 1) <= 0.03) return null;
  return risk('blocker', 'cover_aspect_mismatch', field, `封面 ${width}×${height}，${platform}要 ${want} —— 会被硬裁`);
}

export function contactRisk({ text, platform = '平台' }) {
  const { contacts } = scanForbidden(String(text ?? ''));
  if (!contacts.length) return null;
  return risk('blocker', 'contact_in_body', 'body', `正文含联系方式（${contacts.slice(0, 3).join('、')}），${platform}不允许`);
}

export function urlRisk({ text, platform = '平台' }) {
  const { urls } = scanForbidden(String(text ?? ''));
  if (!urls.length) return null;
  return risk('blocker', 'url_in_body', 'body', `正文含网址（${urls.slice(0, 3).join('、')}），${platform}不允许`);
}

/** publish.json 没给这一项，页面上填的是 operation 配置里的默认值。 */
export function configDefaultRisk({ field, value, config = 'operation 配置' }) {
  const shown = value === undefined || value === '' ? '' : `「${value}」`;
  return risk('warn', 'config_default_used', field, `「${field}」publish.json 没给，填的是${config}默认值${shown}`);
}

/** 上游给了这一项，但驱动填不了（平台页面上没有这个控件，或驱动还没支持）。 */
export function unsupportedFieldRisk({ field, reason = '' }) {
  return risk('warn', 'unsupported_field', field, `「${field}」上游给了但驱动填不了，页面上没有${reason ? `（${reason}）` : ''}`);
}

/** 合集 / 分类 / 频道在账号目录里找不到：没选，或退到了别的项。 */
export function catalogMissRisk({ field, want, got = '', platform = '平台' }) {
  return risk('warn', 'catalog_miss', field, `${platform}账号里没有「${want}」${got ? `，实际选了「${got}」` : '，没选'}`);
}

/**
 * 按平台上限跑一遍内容类规则（标题 / 正文 / 联系方式 / 网址 / 封面比例）。
 * limits 用平台表（lib/platforms.mjs）和目标 schema 共用的键名：title_max / body_max / forbid_contact / forbid_url。
 * title 传最终要填进标题框的那个串（不传已缩短的）。
 */
export function collectContentRisks({ platform = '平台', title = '', body = '', bodyLength, cover, limits = {} }) {
  const out = [];
  if (title !== undefined && title !== null && String(title) !== '') {
    const r = titleOverLimitRisk({ title, max: limits.title_max, platform });
    if (r) out.push(r);
  }
  const len = bodyLength ?? [...String(body ?? '')].length;
  if (len > 0) {
    const r = bodyOverLimitRisk({ length: len, max: limits.body_max, platform });
    if (r) out.push(r);
  }
  if (body && limits.forbid_contact) {
    const r = contactRisk({ text: body, platform });
    if (r) out.push(r);
  }
  if (body && limits.forbid_url) {
    const r = urlRisk({ text: body, platform });
    if (r) out.push(r);
  }
  if (cover) {
    const r = coverAspectRisk({ width: cover.width, height: cover.height, want: cover.want, platform });
    if (r) out.push(r);
  }
  return out;
}

// ── 清单 ──────────────────────────────────────────────────────────────────

/** field_sources 里的来源是对象 { source, value }，驱动自己传的是字符串；统一成短标签 */
function srcLabel(source) {
  if (source && typeof source === 'object') return String(source.source || 'unknown');
  return String(source || 'unknown');
}

function brief(v) {
  if (v === undefined) return undefined;
  if (typeof v === 'string') return [...v].length > 60 ? `${[...v].slice(0, 60).join('')}…` : v;
  if (Array.isArray(v)) return v.length > 8 ? v.length : v;
  if (v && typeof v === 'object') {
    try {
      const s = JSON.stringify(v);
      return s.length > 80 ? `${s.slice(0, 80)}…` : v;
    } catch {
      return '[object]';
    }
  }
  return v;
}

/** 这些来源标记说明值不是 publish.json 给的，而是 operation 配置里的默认值 */
const CONFIG_SOURCES = new Set(['config', 'default', 'skipped_unset']);

function normalizeRisks(risks) {
  const out = [];
  const seen = new Set();
  for (const r of Array.isArray(risks) ? risks : []) {
    if (!r || !r.message) continue;
    const key = `${r.rule || ''}|${r.field || ''}|${r.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      level: RISK_LEVELS.includes(r.level) ? r.level : 'warn',
      rule: String(r.rule || ''),
      field: String(r.field || ''),
      message: String(r.message),
    });
  }
  return out;
}

/**
 * 把逐字段回读结果和风险条目合成一张清单。
 *
 * @param {object} o
 * @param {object} [o.fieldsReport]  createFieldsReport().finalize() 的输出；没有就当四桶皆空
 * @param {string[]} [o.requiredFields]  平台必填项（job.required_fields）
 * @param {object[]} [o.risks]  风险条目 { level, rule, field, message }
 * @param {string[]} [o.warnings]  驱动自己打的 ⚠ 告警：原样带着，不影响 cleanForAuto
 * @returns {{cleanForAuto:boolean, filled:object[], skipped:object[], failed:object[], unverified:object[], risks:object[], warnings:string[], reasons:string[]}}
 */
export function assess({ fieldsReport, requiredFields = [], risks = [], warnings = [] } = {}) {
  const fr = fieldsReport || {};
  const applied = Array.isArray(fr.applied) ? fr.applied : [];
  const skippedUnset = Array.isArray(fr.skipped_unset) ? fr.skipped_unset : [];
  const failedIn = Array.isArray(fr.failed) ? fr.failed : [];
  const unverifiedIn = Array.isArray(fr.unverified) ? fr.unverified : [];
  const verifiedReadonlyIn = Array.isArray(fr.verified_readonly) ? fr.verified_readonly : [];

  const filled = [];
  const skipped = skippedUnset.map((e) => ({
    field: String(e.field || ''),
    source: srcLabel(e.source),
    reason: e.reason || 'not_provided',
  }));
  const failed = failedIn.map((e) => ({
    field: String(e.field || ''),
    expected: brief(e.expected),
    actual: brief(e.actual),
    reason: e.reason || 'mismatch',
  }));
  const unverified = unverifiedIn.map((e) => ({
    field: String(e.field || ''),
    reason: e.reason || 'unverified',
  }));

  for (const e of applied) {
    const field = String(e.field || '');
    const missingReadback = e.expected !== undefined && (e.actual === undefined || e.actual === null);
    const boolConflict = typeof e.expected === 'boolean' && typeof e.actual === 'boolean' && e.expected !== e.actual;
    const emptyArrConflict =
      Array.isArray(e.expected) && e.expected.length > 0 && Array.isArray(e.actual) && e.actual.length === 0;
    const emptyStrConflict =
      typeof e.expected === 'string' && e.expected.trim() !== '' && e.actual === '';
    if (boolConflict || emptyArrConflict) {
      failed.push({
        field,
        expected: brief(e.expected),
        actual: brief(e.actual),
        reason: boolConflict ? 'readback_conflict' : 'readback_empty',
      });
      continue;
    }
    if (missingReadback || emptyStrConflict) {
      unverified.push({
        field,
        reason: missingReadback ? 'missing_readback' : 'empty_readback',
      });
      continue;
    }
    filled.push({
      field,
      source: srcLabel(e.source),
      expected: brief(e.expected),
      actual: brief(e.actual),
      // RT-D18（r11-05 实测口径差）：applied 第 5 参的读数证据此前被这里剥掉，清单条目
      // 只剩 {field, source, expected, actual}，读数只活在日志里 —— 现在原样带进 filled
      //（无证据的条目不加键，清单形状向后兼容）。
      ...(e.evidence !== undefined && e.evidence !== null ? { evidence: brief(e.evidence) } : {}),
    });
  }

  // v2.7.0：只读校验（verified_readonly）单列一桶 —— 不是 filled（页面没被设成目标值）、
  // 不是 failed/unverified（校验本身通过了，不阻断 cleanForAuto）。
  const verifiedReadonly = verifiedReadonlyIn.map((e) => ({
    field: String(e.field || ''),
    source: srcLabel(e.source),
    expected: brief(e.expected),
    ...(e.evidence !== undefined && e.evidence !== null ? { evidence: brief(e.evidence) } : {}),
  }));

  // 平台必填项没给 → 拦（提交时校验器已经报过，这里是驱动侧的最后一道）
  const required = new Set(Array.isArray(requiredFields) ? requiredFields : []);
  const missingRequired = skipped
    .filter((s) => required.has(s.field))
    .map((s) => risk('blocker', 'required_missing', s.field, `平台必填项「${s.field}」没给`));

  // 填上了、但值不是 publish.json 给的 → 提醒。不拦：自动发布的槽位现在普遍靠配置默认值。
  const configRisks = [];
  const configSeen = new Set();
  for (const f of filled) {
    if (!CONFIG_SOURCES.has(f.source) || configSeen.has(f.field)) continue;
    configSeen.add(f.field);
    const shown = f.actual === undefined ? '' : String(f.actual);
    configRisks.push(configDefaultRisk({ field: f.field, value: [...shown].length > 20 ? `${[...shown].slice(0, 20).join('')}…` : shown }));
  }

  const allRisks = [...normalizeRisks(risks), ...configRisks, ...missingRequired];
  const blockers = allRisks.filter((r) => r.level === 'blocker');
  const reasons = [
    ...failed.map((f) => `没填上：${f.field}（${f.reason}）`),
    ...unverified.map((u) => `没核验：${u.field}（${u.reason}）`),
    ...blockers.map((b) => b.message),
  ];
  return {
    cleanForAuto: reasons.length === 0,
    filled,
    skipped,
    failed,
    unverified,
    verified_readonly: verifiedReadonly,
    risks: allRisks,
    warnings: [...new Set((Array.isArray(warnings) ? warnings : []).map((w) => String(w || '').trim()).filter(Boolean))],
    reasons,
  };
}

/** 给终端和台账用的一行摘要（先说问题，再说填了什么）。 */
export function summarizeReport(report) {
  if (!report) return '';
  const parts = [];
  const join = (arr, f) => arr.map(f).join('、');
  if (report.failed?.length) parts.push(`没填上 ${report.failed.length}：${join(report.failed, (x) => `${x.field}(${x.reason})`)}`);
  if (report.unverified?.length) parts.push(`没核验 ${report.unverified.length}：${join(report.unverified, (x) => `${x.field}(${x.reason})`)}`);
  const notable = (report.risks || []).filter((r) => r.level !== 'info');
  if (notable.length) parts.push(`风险 ${notable.length}：${join(notable, (r) => `${r.level === 'blocker' ? '[拦]' : '[提醒]'} ${r.message}`)}`);
  if (report.warnings?.length) parts.push(`驱动提醒 ${report.warnings.length}：${report.warnings.join('；')}`);
  const skippedOptional = (report.skipped || []).filter((s) => !(report.risks || []).some((r) => r.rule === 'required_missing' && r.field === s.field));
  if (skippedOptional.length) parts.push(`未给 ${skippedOptional.length}：${join(skippedOptional, (s) => s.field)}`);
  if (report.verified_readonly?.length) parts.push(`仅只读校验 ${report.verified_readonly.length}：${join(report.verified_readonly, (f) => f.field)}`);
  if (report.filled?.length) parts.push(`已填 ${report.filled.length}：${join(report.filled, (f) => f.field)}`);
  return parts.join('｜');
}

// ── 失败归类 ──────────────────────────────────────────────────────────────
//
// 三类的处理方式由编排层决定（publish-all.mjs）：
//   environment   → 重跑解决不了（没登录 / IP 白名单 / ego 不在 / 空间被回收或归用户）→ 台账回 pending、不锁槽
//   transient     → 偶发（超时、页面刷新、上传卡住、限流）→ 副作用 none/draft 时自动重跑，最多 5 次（上限在 publish-all.mjs）
//   deterministic → 驱动或内容侧的确定性问题 → 记 failed，不盲重试
// 归不了类的按 deterministic 处理：宁可让人看一眼，也不盲重试。

/** 确定性：重跑一百次结果一样 */
const DETERMINISTIC_PATTERNS = [
  /JOB_FILE_(?:MISSING|CORRUPT|INVALID)/i,
  /JOB_CONTRACT_MISMATCH/i,
  /RECEIPT_MISMATCH/i,
  /ENOENT:\s/, // 素材等本机文件不存在（fs 的写法）；spawn ... ENOENT 是 ego 不在，归 environment
  /EISDIR/i,
  /无效的图片|不是图片|unsupported image/i,
  /超出.{0,6}(?:上限|限制)|exceeds? (?:the )?limit/i,
  /正文过长|too long/i,
  /找不到.{0,8}(?:输入框|编辑器|上传入口)/i,
  /缺少必填参数/,
];

/** 环境类：登录态、验证、网络出口、ego 本身、任务空间 */
const ENVIRONMENT_PATTERNS = [
  /未登录|登录态?(?:已)?失效|请.{0,4}(?:扫码|登录)|login required|not logged in|passport\.|\/login\b/i,
  /验证码|二次验证|两步验证|安全验证|滑块|captcha|\b2fa\b|风控/i,
  /ip\s*whitelist|invalid\s+ip|40164|ip白名单|白名单/i,
  /ego[- ]browser|EGO_NOT_RUNNING|spawn\s+\S+\s+ENOENT|找不到\s*ego/i,
  /task space not found|空间(?:已)?(?:被)?回收|空间归用户|with the user|hard\s*stop|take\s?over/i,
  /ENOTFOUND|ETIMEDOUT|EHOSTUNREACH|ECONNREFUSED|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_PROXY|ERR_CONNECTION|网络(?:不|未)通|断网/i,
  /system busy|系统繁忙|-1\s*系统/,
  // 带校验的点击（lib/click.mjs）报的：元素怎么滚都在视口外 —— ego lite 窗口太小（12-22 实测 780×613），
  // 换个大窗口就好，不是内容或驱动逻辑的问题
  /视口外/,
];

/** 偶发：等一等、换一次就好 */
const TRANSIENT_PATTERNS = [
  /超时|timeout|timed out/i,
  /execution context was destroyed|target closed|page crashed|frame was detached|navigation/i,
  /socket hang up|ECONNRESET|EPIPE|EAI_AGAIN/i,
  /操作频繁|too many requests|\b429\b|rate limit|\bfreq\b/i,
  /stalled|卡住|没有进展|上传失败，请重试|请稍后(?:再试|重试)/i,
  /silent upload drop|既未出现表单也未进入上传/i,
  /node is (?:not visible|detached)|element is not attached|stale element/i,
];

/**
 * @param {string|Error|null} err  驱动抛出的错误，或编排层给的失败原因
 * @returns {'environment'|'transient'|'deterministic'}
 */
export function classifyFailure(err) {
  const msg = String(err?.message ?? err ?? '');
  if (!msg.trim()) return 'deterministic';
  if (DETERMINISTIC_PATTERNS.some((re) => re.test(msg))) return 'deterministic';
  if (ENVIRONMENT_PATTERNS.some((re) => re.test(msg))) return 'environment';
  if (TRANSIENT_PATTERNS.some((re) => re.test(msg))) return 'transient';
  return 'deterministic';
}

/** 副作用等级只升不降 */
export function bumpSideEffect(current, next) {
  if (!SIDE_EFFECTS.includes(next)) return SIDE_EFFECTS.includes(current) ? current : 'none';
  return SIDE_EFFECTS.indexOf(next) > SIDE_EFFECTS.indexOf(current) ? next : current || 'none';
}
