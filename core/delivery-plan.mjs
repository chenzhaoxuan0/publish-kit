// delivery-plan.mjs — **业务线（图文/视频）× 平台**的共用逻辑（无副作用，可单测）
//
// 它解决三件事：
//   ① 「同一个平台的两条线怎么区分」—— `line` 字段 + 槽位 key（slot）
//   ② 「规格从哪来」—— 上游 manifest 优先；上游没有 manifest 时退回 sources.yaml 平台条目
//   ③ 「视频线的体检」—— operation 的 lib/preflight.mjs 是**投递单图文口径**
//      （查图集张数），视频线没有图集 → 视频线另有���套判据（这里实现）
//
// ⚠️ 为什么不用 .agents/skills/ego-publish/lib/plan.mjs：
//   那份是**上游项目目录口径**（路径相对 01_projects/<期>/）；
//   本项目是**投递单口径**（路径相对 deliveries/<id>/）。
//   两边路径基准不同，不能直接复用同一份路径表 —— 这里只借它的**语义**
//   （line / suffix / 视频号 16 字上限 / 标题变体优先于全局标题）。
//
// ⚠️ 槽位 key（slot）的约定（台账与回填都靠它区分两条线）：
//   图文线 → key（douyin）
//   视频线 → key + '-video'（douyin-video）；该平台**没有**图文线时 → key（bilibili）
//   判定「有没有图文线」看投递单里同 key 的另一条线在不在 —— 不猜。

import fs from 'node:fs';
import path from 'node:path';
import { LONGFORM_KEYS, PLATFORMS } from '../lib/platforms.mjs';
// ⚠ 长文通道清单（哪些长文线有更宽的兜底通道）—— 唯一事实源在 longform-channel.mjs
import { LONGFORM_API_KEYS, LONGFORM_BROWSER_FALLBACK } from './longform-channel.mjs';

/** 视频线条目的标题后缀（台账区分两条线的既有约定，link-hub / publish-reconcile 都认它） */
export const VIDEO_SUFFIX = '(视频)';

/**
 * 视频线的平台硬约束。
 *
 * 只登记**有出处**的数字：
 *   · 视频号标题 ≤16 字 —— plan.mjs 注释（content 侧）写明「全链路唯一会 throw 的上限」
 *   · 视频号标题不支持 - # ，—— content 侧 preflight 的判据
 * 其余平台（如抖音 20 字）已经在 .agents/skills/ego-publish/lib/platforms.mjs 里登记，
 * 这里不重复造第二份事实源。
 */
/**
 * 长文线的平台硬约束（只登记**有出处**的数字）。
 *
 * ⚠️ 标题上限的事实源在 .agents/skills/ego-publish/lib/platforms.mjs 的 limits 里
 *    （platformLimits 参数会把那边传进来）；这里只放**本模块自己要用**的补充项。
 */
export const PLATFORM_LIMITS = {
  'wechat-article': { title_max: 64 },
  'zhihu-article': { title_max: 100 },
  'bilibili-opus': { title_max: 50, body_max: 100000 },
  // B站专栏文章（2026-12-08 恢复上线）：标题 ≤50 字（实测 maxlength=50）/ 正文 ≤10 万字符（编辑器计数器）。
  // 小红书卡片贴图：标题 ≤20 字 / 正文 ≤1000 字符 / 话题标签 ≤10 个 / 单篇贴图 ≤18 张。
  'xiaohongshu-card': {
    title_max: 20,
    body_max: 1000,
    body_min: 100,     // 文案稿下限（字节）——比长正文短得多，别拿长文的 500 卡它
    tags_max: 10,
    images_max: 18,    // 小红书单篇贴图硬上限
  },
};

export const VIDEO_LIMITS = {
  shipinhao: {
    title_max: 16,
    // 视频号标题的符号白名单（连字符 / 井号 / 逗号不支持）
    title_bad_chars: /[-#，,]/g,
  },
};

/** 取业务线；没写 line 就是图文线（向后兼容：老投递单没有这个字段） */
export function lineOf(entry) {
  const l = String(entry?.line || 'image').trim().toLowerCase();
  if (l === 'video') return 'video';
  if (l === 'longform') return 'longform';
  return 'image';
}

/**
 * 这个 key 是不是长文通道的独立平台（wechat-article / zhihu-article / xiaohongshu-card）。
 *
 * ⚠️ **为什么不看 line 字段**：长文线的平台 key 本身就是独立的
 *    （见 .agents/skills/ego-publish/lib/platforms.mjs 的 LONGFORM_KEYS）。
 *    投递单里 line 写错/漏写时，靠 key 也能认出来 → 不会把长文稿当卡集发出去。
 */
export function isLongformEntry(entry) {
  const key = String(entry?.key || '').trim();
  return LONGFORM_KEYS.includes(key) || lineOf(entry) === 'longform';
}

/**
 * 槽位 key（台账 / 正文文件名 / 内容指纹都用它）。
 * @param {object} entry        投递单或 sources.yaml 的平台条目
 * @param {Array}  allPlatforms 同一张表里的全部平台条目（用来判「有没有图文线孪生」）
 */
export function slotKeyOf(entry, allPlatforms = []) {
  const key = entry?.key || '';
  // 长文线：平台 key 本身就是独立的（wechat-article ≠ wechat）→ 槽位直接用 key。
  //   同名冲突不可能发生，**不需要**加后缀。
  if (isLongformEntry(entry)) return key;
  if (lineOf(entry) !== 'video') return key;
  const hasImageTwin = (allPlatforms || []).some(
    (p) => p?.key === key && lineOf(p) !== 'video'
  );
  return hasImageTwin ? `${key}-video` : key;
}

/** 平台标签（优先 sources.yaml 的 label，其次平台注册表） */
export function labelOf(entry, registry = {}) {
  return entry?.label || registry[entry?.key]?.label || entry?.key || '';
}

/** 平台条目里是否带了「物料计划」（body/media/video/covers/tags/titleFile） */
export function hasMaterialPlan(source) {
  return (source?.platforms || []).some(
    (p) =>
      p?.body ||
      p?.media ||
      p?.video ||
      p?.covers ||
      p?.cover ||   // ← 长文线：单张封面（不是数组）
      p?.tags ||
      p?.titleFile
  );
}

/**
 * 解析每个平台的**规格**。
 *
 * 规格有两个可能的出处，优先级固定：
 *   ① 上游 `manifest.json` 的 `manuscripts[platform]`（现有行为，aesthetic 走这条）
 *      —— manifest 里没有该平台 → **跳过 + 告警**（不猜规格，保持现有行为）
 *   ② sources.yaml 平台条目自带的 `chars` / `limits`（上游没有 manifest 时的兜底，
 *      例如 news 线）—— 日志会标明「规格来自 sources.yaml」
 *
 * @returns {{entries: Array, specSource: 'manifest'|'sources'|'none', skipped: Array}}
 */
export function resolveSpecs({ source, manifest = null, manifestAvailable = false }) {
  const entries = [];
  const skipped = [];
  const list = source?.platforms || [];

  for (const src of list) {
    const line = lineOf(src);
    const slot = slotKeyOf(src, list);
    const m = manifestAvailable ? manifest?.manuscripts?.[src.key] : null;

    if (manifestAvailable && !m) {
      // 现有行为：manifest 是规格的事实源，里面没有这个平台 → 跳过，不猜
      skipped.push({ key: src.key, line, why: `manifest 里没有 ${src.key} 的正文规格` });
      continue;
    }

    const spec = m || {};
    entries.push({
      key: src.key,
      line,
      slot,
      src,
      spec,
      // 规格来源：manifest 优先；没有 manifest 时用 sources.yaml 自带的 chars/limits
      // ⚠️ 正文路径：**物料计划（sources.yaml 的 body）优先于 manifest 的 file** ——
      //    物料计划点名了「这条线的正文是哪个文件」，比 manifest 更具体
      //    （manifest 里通常只有图文线的分稿，没有视频线的）。
      body: src.body || (m ? spec.file || '' : ''),
      chars: m ? spec.chars || {} : src.chars || {},
      limits: m ? spec.limits || [] : src.limits || [],
      title: (m ? spec.title : src.title) || '',
    });
  }

  const specSource = manifestAvailable ? 'manifest' : entries.length ? 'sources' : 'none';
  return { entries, skipped, specSource };
}


/**
 * 小红书文案稿（final-小红书.md）的结构解析。
 *
 * 格式（上游 check-delivery.cjs 卡死，operation 这边按同一口径复检）：
 *   第 1 行  `# 标题`          → 标题（小红书 ≤20 字）
 *   中间     正文段落          → 正文（≤1000 字符）
 *   末行     `#话题 #话题`     → 话题标签（≤10 个）
 *
 * 为什么自己解析而不是读 JSON：小红书是**人工通道**（零自动化），人是从这份 md 里
 * 复制粘贴的 → 文件本身就是交付物，机器只做校验，不引入第二份事实源。
 */
export function isXhsProductionNote(line) {
  return /^>\s*发布标题（小红书图文，来自 titles\.xiaohongshu，/u.test(String(line).trim());
}

export function parseXhsCopy(text) {
  const rest = String(text || '').trim().split(/\r?\n/);
  const title = rest.shift().replace(/^#{1,6}\s+/, '').trim();
  // Only strip the known legacy generator header. Editorial quotes are part of the copy.
  const first = rest.findIndex((line) => line.trim());
  if (first >= 0 && isXhsProductionNote(rest[first])) rest.splice(first, 1);
  const tags = [];
  const last = rest.at(-1)?.trim();
  if (last && /^(?:#[^\s#]+(?:\s+|$))+$/u.test(last)) {
    rest.pop();
    for (const s of last.split(/\s+/)) tags.push(s.slice(1));
  }
  const body = rest.join('\n').trim();
  return { title, body, tags, bodyChars: charLen(body) };
}

/**
 * 长文线体检（**不碰浏览器**）。
 *
 * 与图文线（查图集张数）、视频线（查视频/封面/标签文件）的分工：
 *   长文线**没有图集**，只有「一篇长正文 + 一张封面」→ 查这四件事：
 *     ① 正文文件在不在、有多大（长文正文最少 500 字节）
 *     ② 封面文件在不在、是不是合法 PNG（读 PNG 头拿真实像素，不靠文件名猜比例）
 *     ③ 标题在不在、有没有超平台上限（**只查不截**）
 *     ④ 正文里有没有残留本地图片路径（平台编辑器不认本机路径 → 图会挂）
 *
 * 规则：缺文件 / 标题超限 / 本地路径残留 → **error**（拦住，不填单）
 *      封面尺寸与期望不符、正文偏短 → warn
 */
export function longformPreflight({ spec, deliveryDir, platformLimits = {} }) {
  const errors = [];
  const warns = [];
  const platforms = [];

  for (const p of spec?.platforms || []) {
    if (!isLongformEntry(p)) continue;
    const key = p.key;
    const label = p.label || key;
    const e = [];
    const w = [];
    const lim = { ...(platformLimits[key] || {}), ...(PLATFORM_LIMITS[key] || {}) };

    // ── 卡片分组清单（先读：下面 ① 正文那块要判断「有没有单一 body」）────
    let man = null;
    let manAbs = p.cardsManifest ? path.join(deliveryDir, p.cardsManifest) : '';
    if (manAbs && fs.existsSync(manAbs)) {
      try {
        man = JSON.parse(fs.readFileSync(manAbs, 'utf8'));
      } catch (err) {
        e.push(`分组清单 JSON 语法错误：${p.cardsManifest}（${err.message}）`);
      }
    }
    const manPosts = Array.isArray(man?.posts) ? man.posts : [];
    // 多篇模型（小红书把一篇长文拆成 N 篇，每篇一份文案稿）→ 没有单一 body 是正常的
    const multiPost = manPosts.some((po) => po && po.caption);

    // ① 正文
    let bodyText = '';
    let bodyPath = '';
    const bodyRel = p.body || '';
    if (!bodyRel) {
      if (!multiPost) e.push('投递单没写 body（长文正文路径）');
    } else {
      bodyPath = path.join(deliveryDir, bodyRel);
      if (!fs.existsSync(bodyPath)) {
        e.push(`正文文件不存在：${bodyRel}`);
      } else {
        bodyText = fs.readFileSync(bodyPath, 'utf8');
        const bytes = Buffer.byteLength(bodyText, 'utf8');
        const minBytes = lim.body_min || 500;
        if (bytes < minBytes) {
          e.push(`正文过小（${bodyRel} ${bytes} 字节 < ${minBytes}）——多半上游发布稿没生成`);
        }
        // ⚠️ 正文长度上限：**只对人工通道查死**。
        //   自动通道（公众号/知乎）由各自的填单脚本在填单前把关（超限 = 明确失败并指路），
        //   这里再拦一遍会跟脚本的口径打架；
        //   人工通道（小红书卡片）没有脚本兜底 → 规格必须在这里卡死，否则超限稿被交到人手上。
        if (lim.body_max && PLATFORMS[key]?.automation === 'manual') {
          const n = charLen(bodyText.trim());
          if (n > lim.body_max) {
            e.push(`正文 ${n} 字符超平台上限 ${lim.body_max} 字符（${label}）`);
          }
        }
        // ⚠ 自动通道的**超限预警**（2026-12-08）：只告警，不拦。
        //   为什么不能拦：公众号长文超 2 万字符时会**自动改走网页通道**（承载约 3 万字）
        //     → 硬拦会误伤那条自动降级路径。
        //   为什么还要告警：微博/抖音/头条长文**没有更宽的兜底通道** → 填单时才会明确失败，
        //     提前一句告警能省一整轮浏览器操作（长文平台不分期 → 不切片绕）。
        const canDegrade = LONGFORM_API_KEYS.includes(key) && Boolean(LONGFORM_BROWSER_FALLBACK[key]);
        if (lim.body_max && PLATFORMS[key]?.automation === 'auto' && !canDegrade) {
          const n = charLen(bodyText.trim());
          if (n > lim.body_max) {
            w.push(
              `正文 ${n} 字符超平台上限 ${lim.body_max} 字符（${label}）→ 填单时会**明确失败并指路**` +
                `（长文平台不分期：不切片、不截断）`
            );
          }
        }
        // 本地图片路径残留：平台编辑器只认外链（图片走图床）
        const localPath = bodyText.match(
          /(?<![A-Za-z])[A-Za-z]:[\\/](?!\/)[^\s)"']+\.(png|jpe?g|gif|webp)/i
        );
        if (localPath) {
          e.push(`正文残留本地图片路径：${localPath[0]} —— 平台不认本机路径，图片会挂`);
        }
      }
    }

    // ② 封面（单张，不是数组）
    const coverRel = p.cover || (Array.isArray(p.covers) ? p.covers[0] : '');
    let coverPath = '';
    if (!coverRel) {
      e.push('投递单没写 cover（长文线封面）');
    } else {
      coverPath = path.join(deliveryDir, coverRel);
      if (!fs.existsSync(coverPath)) {
        e.push(`封面不存在：${coverRel}`);
      } else {
        const dim = readPngSize(coverPath);
        if (!dim) {
          e.push(`封面不是合法 PNG：${coverRel}`);
        } else if (p.cover_size && (dim.w !== p.cover_size.w || dim.h !== p.cover_size.h)) {
          w.push(
            `封面尺寸 ${dim.w}x${dim.h} 与期望 ${p.cover_size.w}x${p.cover_size.h} 不一致`
          );
        }
      }
    }

    // ②.5 卡片物料（小红书贴图：卡片序列 + 分组清单）
    //
    // 为什么单独一套：小红书**单篇贴图 ≤18 张**，而长文卡片序列动辄 40+ 张
    //   → 上游按 18 分组写成分组清单（xhs-posts.json），这里校验：
    //     ① 每条贴图的张数 ≤18（超了平台直接拒收）
    //     ② 清单引用的卡片文件**真的在投递单里**（人工要照着上传，缺一张就发不出去）
    //     ③ 每条贴图的标题 ≤20 字（标题超限 = 贴不出去）
    let cardSummary = null;
    if (p.cards || p.cardsManifest) {
      const cardsRel = p.cards || '';
      const manRel = p.cardsManifest || '';
      const cardsAbs = cardsRel ? path.join(deliveryDir, cardsRel) : '';
      if (!cardsRel) {
        e.push('投递单没写 cards（贴图卡片目录）');
      } else if (!fs.existsSync(cardsAbs)) {
        e.push(`卡片目录不存在：${cardsRel}`);
      }
      if (!manRel) {
        e.push('投递单没写 cardsManifest（贴图分组清单）');
      } else if (!fs.existsSync(manAbs)) {
        e.push(`分组清单不存在：${manRel}`);
      } else if (!man) {
        e.push(`分组清单解析失败：${manRel}`);
      } else {
        const maxPer = Number(man.maxPerPost || lim.images_max || 18);
        const posts = manPosts;
        if (!posts.length) {
          e.push(`分组清单里没有 posts：${manRel}`);
        }
        let total = 0;
        posts.forEach((po, i) => {
          const files = Array.isArray(po.files) ? po.files : [];
          total += files.length;
          if (!files.length) e.push(`分组清单第 ${i + 1} 条没有卡片文件`);
          if (files.length > maxPer) {
            e.push(`分组清单第 ${i + 1} 条有 ${files.length} 张卡片，超小红书单篇上限 ${maxPer} 张`);
          }
          if (po.title && lim.title_max && charLen(po.title) > lim.title_max) {
            e.push(`分组清单第 ${i + 1} 条的标题 ${charLen(po.title)} 字超上限 ${lim.title_max} 字：${po.title}`);
          }
          if (cardsAbs && fs.existsSync(cardsAbs)) {
            const missing = files.filter((f) => !fs.existsSync(path.join(cardsAbs, f)));
            if (missing.length) {
              e.push(`分组清单第 ${i + 1} 条引用了投递单里没有的卡片：${missing.slice(0, 3).join(', ')}${missing.length > 3 ? ' …' : ''}`);
            }
          }
          // ④ **每篇一份文案稿**（教程线 EP006 起）：清单里 caption 指向投递单内的稿子
          //    人工通道没有脚本兜底 → 稿子在不在 / 正文长度 / 标签数 都要在这里卡死。
          if (po.caption) {
            const capRel = String(po.caption);
            const capAbs = path.join(deliveryDir, capRel);
            if (!fs.existsSync(capAbs)) {
              e.push(`分组清单第 ${i + 1} 条的文案稿不存在：${capRel}`);
            } else {
              const c = parseXhsCopy(fs.readFileSync(capAbs, 'utf8'));
              if (!c.body) {
                e.push(`第 ${i + 1} 篇的文案稿没有正文（只有标题和标签 = 发不出去）`);
              }
              if (lim.body_max && c.bodyChars > lim.body_max) {
                e.push(`第 ${i + 1} 篇文案正文 ${c.bodyChars} 字符超平台上限 ${lim.body_max} 字符`);
              }
              if (lim.tags_max && c.tags.length > lim.tags_max) {
                e.push(`第 ${i + 1} 篇文案话题标签 ${c.tags.length} 个，超上限 ${lim.tags_max} 个`);
              }
              if (c.title && lim.title_max && charLen(c.title) > lim.title_max) {
                // 人工通道：标题可以在 App 里改 → 告警（不拦住）
                w.push(`第 ${i + 1} 篇文案稿首行 ${charLen(c.title)} 字超小红书标题上限 ${lim.title_max} 字（人工可在 App 里改）：${c.title}`);
              }
              if (po.title && c.title && c.title !== po.title) {
                w.push(`第 ${i + 1} 篇文案稿首行标题与清单标题不一致（清单「${po.title}」/ 稿子「${c.title}」）—— 以哪个为准由人工定`);
              }
            }
          }
        });
        if (total) cardSummary = { total, posts: posts.length, maxPer };
      }
    }

    // ③ 标题（**只查不截** —— 截出来是半句话）
    const { title } = resolveTitle({ deliveryDir, entry: p, spec });
    if (!title) {
      e.push(`「${label}」解析不到标题（既没有 titleFile 也没有投递单 title）`);
    } else if (lim.title_max) {
      const n = charLen(title);
      if (n > lim.title_max) {
        e.push(`标题 ${n} 字超平台上限 ${lim.title_max} 字（${label}）：${title}`);
      } else if (n >= lim.title_max - 1) {
        w.push(`标题 ${n} 字已顶到「${label}」上限 ${lim.title_max} 字`);
      }
    }

    // ③.5 小红书文案稿专项：标题一致 + 话题标签数
    //   （标题一致 = 投递单的 titleFile 与文案稿首行是同一个标题；
    //     不一致 = 人照着文案稿复制标题、机器照着 titleFile 校验，两边对不上）
    let copy = null;
    if (key === 'xiaohongshu-card' && bodyText) {
      copy = parseXhsCopy(bodyText);
      if (!copy.title) {
        e.push('小红书文案稿没有标题（首行必须是 `# 标题`）');
      } else if (title && copy.title !== title) {
        e.push(`小红书标题两处不一致：投递单 titleFile「${title}」≠ 文案稿首行「${copy.title}」`);
      }
      if (lim.tags_max && copy.tags.length > lim.tags_max) {
        e.push(`小红书话题标签 ${copy.tags.length} 个，超上限 ${lim.tags_max} 个`);
      }
      if (!copy.body) {
        e.push('小红书文案稿没有正文（只有标题和标签 = 发不出去）');
      }
    }

    platforms.push({
      key,
      label,
      line: 'longform',
      ok: e.length === 0,
      errors: e,
      warns: w,
      bodyChars: bodyText ? charLen(bodyText.trim()) : 0,
      bodyPath,
      coverPath,
      title,
      cards: cardSummary,
      copy,
    });
  }

  return { errors, warns, platforms };
}

/** 读 PNG 头里的真实像素宽高（不靠文件名猜比例 —— 比例名是不可靠的） */
function readPngSize(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(24);
    fs.readSync(fd, buf, 0, 24, 0);
    if (buf.readUInt32BE(0) !== 0x89504e47) return null; // 不是 PNG
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    return w > 0 && h > 0 ? { w, h } : null;
  } catch (_) {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** code point 计数（跟平台说的「字」一致，不按字节） */
export function charLen(s) {
  return [...String(s || '')].length;
}

/**
 * 标题解析（投递单口径）。优先级：
 *   ① `titleFile` 的内容（短变体，如视频号 ≤16 字）—— **不截断**
 *   ② 投递单 `platforms[].title`
 *   ③ 投递单顶层 `title`
 */
export function resolveTitle({ deliveryDir, entry, spec }) {
  const rel = entry?.titleFile;
  if (rel) {
    const p = path.join(deliveryDir, rel);
    if (fs.existsSync(p)) {
      const t = String(fs.readFileSync(p, 'utf8')).trim();
      if (t) return { title: t, from: 'titleFile' };
    }
  }
  const t = String(entry?.title || spec?.title || '').trim();
  return { title: t, from: entry?.title ? 'platform.title' : 'delivery.title' };
}

/** 投递单目录下的文件是否存在（相对投递单目录） */
function existsRel(deliveryDir, rel) {
  if (!rel) return false;
  return fs.existsSync(path.join(deliveryDir, rel));
}

/**
 * 视频线体检（**不碰浏览器**）。
 *
 * 与图文线体检（.agents/skills/ego-publish/lib/preflight.mjs）的分工：
 *   图文线查「图集张数对不对得上」；视频线没有图集，改查
 *   「视频/封面/标签文件在不在、正文有没有超上限、标题有没有超上限」。
 *
 * 规则：
 *   · 缺文件 / 超硬上限 → **error**（拦住，不填单）
 *   · 超过建议上限（body_warn）、标题贴边 → warn
 *   · 视频号标题超 16 字 → **error，不截断**（截出来是半句话）
 */
export function videoPreflight({ spec, deliveryDir, platformLimits = {} }) {
  const errors = [];
  const warns = [];
  const platforms = [];

  for (const p of spec?.platforms || []) {
    if (lineOf(p) !== 'video') continue;
    if (isLongformEntry(p)) continue; // 长文线不走视频体检
    const key = p.key;
    const label = p.label || key;
    const e = [];
    const w = [];
    const lim = { ...(platformLimits[key] || {}), ...(VIDEO_LIMITS[key] || {}) };

    // ① 正文
    let bodyText = '';
    const bodyRel = p.body || '';
    const bodyPath = path.join(deliveryDir, bodyRel);
    if (!bodyRel) {
      e.push('投递单没写 body（视频线正文路径）');
    } else if (!fs.existsSync(bodyPath)) {
      e.push(`正文文件不存在：${bodyRel}`);
    } else {
      bodyText = fs.readFileSync(bodyPath, 'utf8');
      const n = charLen(bodyText.trim());
      const hardMax = Number(p.body_max || lim.body_max || 0);
      const warnMax = Number(p.body_warn || 0);
      if (hardMax && n > hardMax) {
        e.push(`正文 ${n} 字超平台硬上限 ${hardMax} 字（${label}）—— 平台会截断或拒稿`);
      } else if (warnMax && n > warnMax) {
        w.push(`正文 ${n} 字超过「${label}」这条线的建议上限 ${warnMax} 字（平台硬上限 ${hardMax || '?'}）`);
      }
      if (p.chars?.max && n > Number(p.chars.max)) {
        w.push(`正文 ${n} 字超规格上限 ${p.chars.max} 字（chars.max）—— 内容侧自己确认`);
      }
      if (p.chars?.min && n < Number(p.chars.min)) {
        w.push(`正文 ${n} 字低于规格下限 ${p.chars.min} 字（chars.min）—— 内容偏薄，确认是否有意`);
      }
    }

    // ② 视频文件
    const videoRel = p.video || '';
    let videoPath = '';
    if (!videoRel) {
      e.push('投递单没写 video（视频文件）');
    } else {
      const abs = path.join(deliveryDir, videoRel);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        videoPath = abs;
      } else {
        // 也允许写成目录 → 取最新的 mp4
        const dirFiles = fs.existsSync(abs)
          ? fs
              .readdirSync(abs)
              .filter((f) => /\.mp4$/i.test(f))
              .map((f) => ({ f, t: fs.statSync(path.join(abs, f)).mtimeMs }))
              .sort((a, b) => b.t - a.t)
          : [];
        if (dirFiles.length) videoPath = path.join(abs, dirFiles[0].f);
        else e.push(`视频文件不存在：${videoRel}`);
      }
      if (videoPath) {
        const mb = fs.statSync(videoPath).size / 1024 / 1024;
        if (mb > 48) {
          w.push(`视频 ${mb.toFixed(1)}MB > 48MB —— 大文件上传路径未实测，留意是否卡住`);
        }
      }
    }

    // ③ 封面
    const covers = Array.isArray(p.covers) ? p.covers : [];
    if (!covers.length) {
      w.push('投递单没写 covers（视频线封面）—— 平台会用自己的默认封面');
    }
    for (const c of covers) {
      if (!existsRel(deliveryDir, c)) e.push(`封面不存在：${c}`);
    }

    // ④ 话题标签文件
    if (p.tags && !existsRel(deliveryDir, p.tags)) {
      e.push(`话题标签文件不存在：${p.tags}`);
    }

    // ⑤ 标题变体文件
    if (p.titleFile && !existsRel(deliveryDir, p.titleFile)) {
      e.push(`标题变体文件不存在：${p.titleFile}`);
    }

    // ⑥ 标题长度（**只查不截**）
    const { title } = resolveTitle({ deliveryDir, entry: p, spec });
    if (title && lim.title_max) {
      const n = charLen(title);
      if (n > lim.title_max) {
        e.push(`标题 ${n} 字超平台上限 ${lim.title_max} 字（${label}）：${title}`);
      } else if (n >= lim.title_max - 1) {
        w.push(`标题 ${n} 字已顶到「${label}」上限 ${lim.title_max} 字`);
      }
    }
    if (title && lim.title_bad_chars) {
      const bad = [...new Set(title.match(lim.title_bad_chars) || [])];
      if (bad.length) {
        e.push(`「${label}」标题含不支持的符号 ${bad.join('、')}（仅支持中文/字母/数字/空格等）`);
      }
    }
    if (!title) {
      w.push(`「${label}」解析不到标题（既没有 titleFile 也没有投递单 title）`);
    }

    platforms.push({
      key,
      label,
      line: 'video',
      ok: e.length === 0,
      errors: e,
      warns: w,
      bodyChars: bodyText ? charLen(bodyText.trim()) : 0,
      bodyPath,
      videoPath,
      title,
    });
  }

  return { errors, warns, platforms };
}
