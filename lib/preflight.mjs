// lib/preflight.mjs — 填单前的物料与合规体检（**不碰浏览器**，普通 node 可跑）
//
// 为什么要有它：
//   填单脚本里的判据只能证明「**页面上的东西**对不对」，
//   证明不了「**喂进去的东西**对不对」。
//   2026-10-20 的少图事故正是这一层失守：
//     投递单里 images 只列了 1 张 → 平台真的只传了 1 张图，
//     而三个平台的判据（「渲染张数 ≥ count」）**全部「通过」** ——
//     count 本身错了，判据就成了一道假的安全网。
//
//   所以体检的定位是：**在起浏览器之前**，把「要发的东西」本身的问题挑出来。
//   挑不出来的（页面行为、平台风控）不归它管，那仍然是填单脚本的判据。
//
// 检查项：
//   ① 受理闸门：投递单 / 台账的 reviewed_by_human 必须为 true（没审过不填单）
//   ② 图集张数：投递单说的张数 == media/ 里实际的文件数
//   ③ 正文长度：在投递单给的 chars 区间内，且不超平台硬上限
//   ④ 违禁内容：网址 / 联系方式（按平台 limits 判定是「禁」还是「注意」）
//   ⑤ 标题长度：不超平台上限（接近上限也提醒 —— 公众号标题上限 32 字）

import fs from 'node:fs';
import path from 'node:path';

// ── 违禁内容扫描 ────────────────────────────────────────────────────────
// 网址：带协议、www. 开头、以及裸域名（小红书/抖音禁的就是「含链接的图文」，
// 裸域名同样算 —— 平台审核看的是能不能点开）。
const URL_RE =
  /https?:\/\/[^\s，。；、）)】」"'<>]+|(?:^|[\s（(【「"'])www\.[^\s，。；、）)】」"'<>]+|\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:com|cn|net|org|cc|top|xyz|vip|shop|me|io|co|info)(?:\/[^\s，。；、）)】」"'<>]*)?/gi;

// 联系方式：手机号、邮箱、以及「微信/vx/QQ + 号码」这类暗语。
// 「微信公众号」这种普通提及不会命中（后面跟的是中文，不是 ID 形态的串）。
const CONTACT_RE =
  /(?:\b1[3-9]\d{9}\b)|(?:[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})|(?:(?:微信|weixin|wx|vx|v信|加v|qq|扣扣)\s*[:：]?\s*[A-Za-z0-9_-]{5,})/gi;

/** 扫出正文里的网址与联系方式 */
export function scanForbidden(text) {
  const t = String(text || '');
  const urls = [...new Set((t.match(URL_RE) || []).map((s) => s.trim()).filter(Boolean))];
  const contacts = [...new Set((t.match(CONTACT_RE) || []).map((s) => s.trim()).filter(Boolean))];
  return { urls, contacts };
}

/** 平台的 limits 里写了「禁」吗？——决定是硬拦还是只告警 */
function limitsForbid(limits) {
  const text = (Array.isArray(limits) ? limits : []).join(' ');
  const mentions =
    /网址|链接|二维码|联系方式|微信|QQ|外链|站外/.test(text) || /禁|不许|不得|违规/.test(text);
  const forbids = /禁|不许|不得|违规|算违规/.test(text);
  return mentions && forbids;
}

/** 该平台的正文里出现网址/联系方式，是硬拦还是只提醒 */
function verdict(limits, kind) {
  const text = (Array.isArray(limits) ? limits : []).join(' ');
  const relevant =
    kind === 'url'
      ? /网址|链接|二维码|外链|站外/.test(text)
      : /联系方式|微信|QQ|二维码|电话/.test(text);
  if (!relevant) return 'warn'; // 这个平台没写这条限制 → 只提醒，不拦
  return limitsForbid(limits) ? 'error' : 'warn';
}

// ── 投递单解析 ──────────────────────────────────────────────────────────

/**
 * 图集继承：**顶层 images 是各平台共用的那套**（aesthetic 的图集五平台共用），
 * 平台级 images 用来覆盖（只有个别平台图集不同时才写）。
 * ⚠️ 不要再让每个平台各写一份 —— 那正是 2026-10-20 少图事故的源头：
 *    模板示例里 weibo 只列了 1 张，照抄就少图。
 */
export function effectiveImages(spec, platform) {
  const own = Array.isArray(platform?.images) && platform.images.length ? platform.images : null;
  const shared = Array.isArray(spec?.images) && spec.images.length ? spec.images : null;
  const list = own || shared;
  return { list, source: own ? '平台级' : shared ? '顶层共享' : '未声明' };
}

/**
 * 图集连续性检查：img-01..img-N 必须**连续**且数量一致。
 * 断号（缺 img-04）会让平台脚本的 count 映射整体错位 —— 平台会拿到错图。
 */
export function checkMediaSequence(files) {
  const errors = [];
  const nums = files.map((f) => parseInt(f.match(/(\d+)/)[1], 10));
  if (!nums.length) return { errors: ['图集目录里没有 img-NN 图片'], contiguous: false };
  for (let i = 0; i < nums.length; i++) {
    if (nums[i] !== i + 1) {
      errors.push(
        `图集编号不连续：第 ${i + 1} 个文件是 ${files[i]}（期望 img-${String(i + 1).padStart(2, '0')}.png）` +
          `—— 平台脚本按序号取图，断号会传错图`
      );
      break;
    }
  }
  return { errors, contiguous: errors.length === 0, count: files.length };
}

/** 媒体目录里实际的图集文件（img-01.png 起连续命名） */
export function mediaFiles(mediaDir) {
  if (!mediaDir || !fs.existsSync(mediaDir)) return [];
  return fs
    .readdirSync(mediaDir)
    .filter((f) => /^img-\d+\.(png|jpe?g)$/i.test(f))
    .sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
}

/** 平台级 title 优先，其次投递单顶层 title */
export function effectiveTitle(spec, platform) {
  const t = platform?.title || spec?.title || '';
  return String(t).trim();
}

/** code point 计数（跟平台说的「字」一致，不按字节） */
export function charLen(s) {
  return [...String(s || '')].length;
}

/**
 * **规格字数**（上游口径）—— 去掉标题行、话题标签行和全部空白后的字数。
 *
 * ⚠️ 2026-10-22 实测踩过：**这里原来用的是 `charLen(整篇正文)`**，
 *    而投递单里 `chars` 是**从上游 manifest 抄的**，上游那边的定义是
 *    「不含标题行与话题标签行、去掉空白」（见 aesthetic 的
 *    `scripts/lib/manuscripts.cjs` 的 `countChars` 与「字数：不含标题行与话题标签行」注释）。
 *    两边口径不一致 → **体检把 5 个平台全拦了**：
 *      知乎 1035 code points vs 规格上限 950 → 误判「超限」；
 *      实际上游口径只算 939 字，**在区间内**（已逐平台对过：464/354/939/945/421，
 *      与上游 status.md 自报的数字**完全一致**）。
 *    → 口径必须跟「规格的出处」一致，否则体检就是一道假的安全网
 *      （这正是少图事故那次的教训：判据只能证明它自己那套口径下的事）。
 *
 * ⚠️ 2026-10-22 追加：**话题标签行有两种形态，判定要一起认**。
 *    上游（aesthetic）那天的实测：微博的话题是「#话题#」——两个井号把话题夹在中间；
 *    单井号（#话题）在微博那里只是普通文字，**不会生成话题链接**。
 *    → 上游微博稿的末行现在是 `#网页设计# #AI编程#`，小红书/抖音仍是 `#话题`。
 *    这里只认单井号的话，微博的末行会被当成正文算进去 → **字数口径偏大**，
 *    体检会误报「超规格上限」（同一个坑：判据要复刻规格作者那套口径）。
 */
const TAG_LINE_RE = /^(?:#[^\s#]+#|#[^\s#]+)(?:\s+(?:#[^\s#]+#|#[^\s#]+))*$/;

export function specChars(text) {
  const lines = String(text || '').split(/\r?\n/);
  let titleSkipped = false;
  const kept = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    // 标题行 = 第一个 markdown 标题（`# 标题`）
    if (!titleSkipped && /^#{1,6}\s+/.test(t)) {
      titleSkipped = true;
      continue;
    }
    // 话题标签行（`#话题 #话题`，井号后**没有**空格）
    if (TAG_LINE_RE.test(t)) continue;
    kept.push(t);
  }
  return [...kept.join('').replace(/\s/g, '')].length;
}

// ── 体检主体 ────────────────────────────────────────────────────────────

/**
 * @param {object} o
 * @param {object} o.spec        投递单（delivery.yaml 解析结果）
 * @param {string} o.deliveryDir 投递单目录
 * @param {object} o.ledger      台账（publish.yaml 解析结果）
 * @param {object} o.platformLimits  平台硬上限 {key: {title_max, body_max}}
 * @returns {{ok:boolean, platforms:Array}}
 */
export function preflight({ spec, deliveryDir, ledger, platformLimits = {} }) {
  const errors = [];
  const warns = [];
  const platforms = [];

  // ① 台账完整性（**硬拦**）：台账是防重复闸门的事实源，缺了它这次填单就没人管
  const reviewedDelivery = spec?.reviewed_by_human === true;
  const dEntry = (ledger?.deliveries || []).find((x) => x.delivery === spec?.delivery);
  const reviewedLedger = dEntry?.reviewed_by_human === true;
  if (!dEntry) {
    errors.push('台账里没有这条投递单 —— 先受理（publish-review 环节一）再填单，否则防重复闸门对它失效');
  }

  // ①' 人工审核标记（**只提醒，不拦**）
  // ⚠️ 2026-10-20 用户拍板：审核就放在「点发布前」——
  //    填单阶段只做机器可查的检查（少图/超长/违规/标题），
  //    需要人眼判断的（内容对不对、图裁得对不对、话题选对没），
  //    在**填好的表单上一眼就能看完**（各通道的终点默认是「停在发布按钮前」）。
  //    所以这里不再拿它当填单前的闸门，只提醒一句。
  if (!reviewedDelivery || !reviewedLedger) {
    warns.push(
      '这期还没标记 reviewed_by_human —— 填单后请**逐个平台核对再点发布**（不拦你填单）'
    );
  }

  const mediaDir = path.join(deliveryDir, 'media');
  const files = mediaFiles(mediaDir);

  for (const p of spec?.platforms || []) {
    const key = p.key;
    const label = p.label || key;
    const e = [];
    const w = [];
    const lim = platformLimits[key] || {};

    // ② 图集张数
    const { list, source } = effectiveImages(spec, p);
    const declared = list ? list.length : 0;
    const imagesOptional = key === 'x-post';
    if (!declared) {
      if (!imagesOptional) {
        e.push(
          `投递单没有声明图集（请在 publish.json 填写 targets["${key}"].assets.images 或顶层 assets.images）`
        );
      }
    } else if (declared !== files.length) {
      e.push(
        `图集张数对不上：投递单声明 ${declared} 张（${source}），media/ 里实际 ${files.length} 张` +
          `（${files.map((f) => f).join(', ') || '空'}）—— 少传就是上次那个事故`
      );
    }

    // ②' 图集**断号**（硬拦）—— 少一张不会少传，是传错图
    if (files.length > 0) {
      const seq = checkMediaSequence(files);
      if (!seq.contiguous) {
        for (const msg of seq.errors) e.push(msg);
      }
    }

    // ③ 正文长度
    const bodyRel = p.body || `body/${key}.md`;
    const bodyPath = path.join(deliveryDir, bodyRel);
    let bodyText = '';
    if (!fs.existsSync(bodyPath)) {
      e.push(`正文文件不存在：${bodyRel}`);
    } else {
      bodyText = fs.readFileSync(bodyPath, 'utf8');
      // ③ 字数分两个口径，别混：
      //    · **规格字数**（specChars：去掉标题行/话题标签行/全部空白）→ 对 `chars` 规格，
      //      **只告警**。上游自己就是「告警不阻塞」（见 specChars 注释），
      //      内容质量由上游的成品红线 + 机械守卫管，运营侧重复拦只会制造假拦截。
      //    · **code point 数**（含空白）→ 对平台硬上限（lim.body_max），**硬拦**。
      //      平台数的是它自己收到的那串字符。
      const spec = specChars(bodyText);
      const n = charLen(bodyText.trim());
      // 微博没有独立标题框，平台脚本会把**平台级** title 并入正文首行
      // → 实际长度要算上那一行（顶层 title 不会进正文，别算它）
      const head = key === 'weibo' && p.title ? charLen(p.title) + 1 : 0;
      const eff = n + head;
      if (p.chars?.max && spec > p.chars.max) {
        w.push(
          `正文 ${spec} 字超规格上限 ${p.chars.max} 字（chars.max；规格口径=不含标题行与话题标签行）` +
            `—— 上游那边同样是告警，不阻塞发布`
        );
      }
      if (p.chars?.min && spec < p.chars.min) {
        w.push(`正文 ${spec} 字低于规格下限 ${p.chars.min} 字（chars.min）—— 内容偏薄，确认是否有意`);
      }
      if (lim.body_max && eff > lim.body_max) {
        e.push(`正文 ${eff} 字（code point）超平台硬上限 ${lim.body_max} 字`);
      }
    }

    // ④ 违禁内容
    const scan = scanForbidden(bodyText);
    if (scan.urls.length) {
      const msg = `正文含网址：${scan.urls.slice(0, 3).join('、')}`;
      if (verdict(p.limits, 'url') === 'error') e.push(msg + '（该平台 limits 明确禁止）');
      else w.push(msg);
    }
    if (scan.contacts.length) {
      const msg = `正文含联系方式：${scan.contacts.slice(0, 3).join('、')}`;
      if (verdict(p.limits, 'contact') === 'error') e.push(msg + '（该平台 limits 明确禁止）');
      else w.push(msg);
    }

    // ⑤ 标题长度（只对有**独立标题字段**的平台有意义；微博无标题框，不查）
    const title = effectiveTitle(spec, p);
    if (title && lim.title_max && key !== 'weibo') {
      const n = charLen(title);
      if (n > lim.title_max) e.push(`标题 ${n} 字超平台上限 ${lim.title_max} 字：${title}`);
      else if (n >= lim.title_max - 1) w.push(`标题 ${n} 字已顶到上限 ${lim.title_max} 字，改标题前先想好`);
    }

    platforms.push({
      key,
      label,
      ok: e.length === 0,
      errors: e,
      warns: w,
      imgCount: declared,
      mediaCount: files.length,
      bodyChars: bodyText ? specChars(bodyText) : 0,
      bodyCodePoints: bodyText ? charLen(bodyText.trim()) : 0,
      title,
      bodyPath,
    });
  }

  return { ok: errors.length === 0, errors, warns, platforms, mediaCount: files.length };
}
