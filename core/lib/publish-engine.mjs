// 06_tools/lib/publish-engine.mjs — Unified bundle submission & execution engine

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { validateBundle, resolvePublishJsonPath } from './bundle-validator.mjs';
import { resolveTrustedSource, compileExecutionPlan } from './bundle-compiler.mjs';
import {
  ALREADY_TOUCHED,
  readLedger,
  batchUpdateLedger,
  checkNotRepeated,
  reserveSlotsAtomic,
  settleSlotAtomic,
} from './ledger-core.mjs';
import { todayShanghai } from './time.mjs';
import { createRunTimer } from './timing.mjs';
import { readCatalog, DEFAULT_CATALOG_PATH } from './catalog.mjs';
import { DEFAULT_SCHEMAS_DIR, DEFAULT_SOURCES_PATH, getTargetSpec } from './schema-loader.mjs';
import { publishAll } from '../publish-all.mjs';
import { linkFileSafe, convertLongformMarkdownBody } from './materialize.mjs';
import { runDoctor } from '../ops-doctor.mjs';
import { probeMediaFile } from './media-probe.mjs';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const WORKSPACE = path.resolve(LIB_DIR, '..', '..');
export const DEFAULT_DELIVERIES_DIR = path.join(WORKSPACE, 'deliveries');

function emptySlotsBuckets() {
  return {
    auto_published: [],
    scheduled: [],
    wait_human: [],
    manual: [],
    sent_unconfirmed: [],
    // 没跑成但已回队列、未锁槽（环境问题）—— 修好环境直接重跑，不是「失败」（2026-12-23）
    returned: [],
    failed: [],
  };
}

function writeJobFile(jobPath, payload) {
  fs.mkdirSync(path.dirname(jobPath), { recursive: true });
  const tmp = `${jobPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, jobPath);
}

/**
 * Materialize frozen snapshot + compat delivery.yaml + per-slot job.json files.
 */
function materializeCompiledDelivery({
  plan,
  validation,
  deliveriesDir,
  ledgersDir,
  reservationBySlot,
  runId,
}) {
  fs.mkdirSync(deliveriesDir, { recursive: true });
  const deliveryDir = path.join(deliveriesDir, plan.delivery_id);
  const stageDir = fs.mkdtempSync(path.join(deliveriesDir, `.stage-${plan.delivery_id}-`));
  const receiptPaths = {};

  try {
    const compatPlatforms = [];
    const sharedMediaRel = [];

    for (const s of [...plan.plan_slots, ...plan.manual_slots]) {
      const assets = s.assets || {};
      const fields = s.fields || {};
      const entry = {
        key: s.key,
        slot: s.slot,
        label: s.label,
        line: s.line,
        automation: s.automation,
        mode: s.automation === 'manual' ? 'manual' : 'auto',
        title: fields.short_title || fields.title || '',
        auto_publish: Boolean(s.auto_publish),
      };

      if (fields.collection) entry.album = fields.collection;
      if (fields.collection !== undefined) entry.collection = fields.collection;
      if (fields.music) entry.music = fields.music;
      if (fields.category) entry.category = fields.category;
      if (fields.sub) entry.sub = fields.sub;
      if (fields.field) entry.field = fields.field;
      if (fields.digest) entry.digest = fields.digest;
      if (fields.source_url) entry.source_url = fields.source_url;
      if (fields.ai_generated !== undefined) entry.ai_generated = fields.ai_generated;
      if (fields.content_declaration !== undefined) entry.content_declaration = fields.content_declaration;
      // R11-D2：reprint 声明的平台额外必填「转载来源」（weibo.video）
      if (fields.reprint_source !== undefined) entry.reprint_source = fields.reprint_source;
      if (fields.original !== undefined) entry.original = fields.original;
      if (fields.source_type !== undefined) entry.source_type = fields.source_type;
      if (fields.crosspost_weitoutiao !== undefined) entry.crosspost_weitoutiao = fields.crosspost_weitoutiao;
      if (fields.hide_location !== undefined) entry.hide_location = fields.hide_location;
      if (fields.claim_source !== undefined) entry.claim_source = fields.claim_source;
      if (fields.open_comment !== undefined) entry.open_comment = fields.open_comment;
      if (fields.auto_chapters !== undefined) entry.auto_chapters = fields.auto_chapters;
      if (fields.ai_highlight !== undefined) entry.ai_highlight = fields.ai_highlight;
      // R11 转正字段：作者（内容元数据，公众号编辑器 input#author）
      if (fields.author !== undefined) entry.author = fields.author;
      // Wave 2B 通用字段透传（zhihu.video / weibo.post / toutiao.article / toutiao.post）
      if (fields.comment_policy !== undefined) entry.comment_policy = fields.comment_policy;
      if (fields.visibility !== undefined) entry.visibility = fields.visibility;
      if (fields.declarations !== undefined) entry.declarations = fields.declarations;
      if (fields.location !== undefined) entry.location = fields.location;
      if (fields.topics !== undefined) entry.topics = fields.topics;
      if (fields.schedule_at !== undefined) entry.schedule_at = fields.schedule_at;
      // Wave 4A 通用字段透传（zhihu.pin / zhihu.article / weibo.article）
      if (fields.circle !== undefined) entry.circle = fields.circle;
      if (fields.column !== undefined) entry.column = fields.column;
      if (fields.fans_only_read !== undefined) entry.fans_only_read = fields.fans_only_read;
      if (fields.recommend_article !== undefined) entry.recommend_article = fields.recommend_article;
      // Wave 4C 通用字段透传（zhihu.article / bilibili.video / toutiao.video / weibo.video）
      if (fields.reward_setting !== undefined) entry.reward_setting = fields.reward_setting;
      if (fields.content_source !== undefined) entry.content_source = fields.content_source;
      if (fields.self_shot !== undefined) entry.self_shot = fields.self_shot;
      if (fields.self_shot_date !== undefined) entry.self_shot_date = fields.self_shot_date;
      if (fields.self_shot_province !== undefined) entry.self_shot_province = fields.self_shot_province;
      if (fields.self_shot_city !== undefined) entry.self_shot_city = fields.self_shot_city;
      if (fields.question_submit !== undefined) entry.question_submit = fields.question_submit;
      if (fields.fans_dynamic !== undefined) entry.fans_dynamic = fields.fans_dynamic;
      if (fields.subtitles !== undefined) {
        const subRaw = typeof fields.subtitles === 'object' && fields.subtitles !== null
          ? String(fields.subtitles.path || fields.subtitles.file || '').trim()
          : String(fields.subtitles || '').trim();
        const subAbs = subRaw ? (path.isAbsolute(subRaw) ? subRaw : path.join(validation.bundle_root, subRaw)) : '';
        if (subRaw && fs.existsSync(subAbs)) {
          const sRel = `subtitles/${path.basename(subRaw)}`;
          linkFileSafe(subAbs, path.join(stageDir, sRel));
          entry.subtitles = typeof fields.subtitles === 'object' && fields.subtitles !== null
            ? { ...fields.subtitles, path: sRel }
            : sRel;
        } else {
          entry.subtitles = fields.subtitles;
        }
      }
      if (fields.hide_in_space !== undefined) entry.hide_in_space = fields.hide_in_space;
      if (fields.video_visibility !== undefined) entry.video_visibility = fields.video_visibility;
      if (fields.watermark !== undefined) entry.watermark = fields.watermark;
      if (fields.recreate_allowed !== undefined) entry.recreate_allowed = fields.recreate_allowed;
      if (fields.close_danmaku !== undefined) entry.close_danmaku = fields.close_danmaku;
      if (fields.comment_enabled !== undefined) entry.comment_enabled = fields.comment_enabled;
      if (fields.featured_comment !== undefined) entry.featured_comment = fields.featured_comment;
      if (fields.allow_clip !== undefined) entry.allow_clip = fields.allow_clip;
      if (fields.related_original !== undefined) entry.related_original = fields.related_original;
      // Wave 5A-1 通用字段透传（douyin.video/image/article + bilibili.article）
      if (fields.anthology !== undefined) entry.anthology = fields.anthology;
      if (fields.has_header_image !== undefined) entry.has_header_image = fields.has_header_image;
      if (fields.header_image !== undefined) entry.header_image = fields.header_image;
      if (fields.cover !== undefined && s.line === 'image') entry.cover = fields.cover;
      // Wave 5A-2 通用字段透传（shipinhao.video + wechat.article/newspic）
      if (fields.link !== undefined) entry.link = fields.link;
      if (fields.activity !== undefined) entry.activity = fields.activity;
      if (fields.only_fans_comment !== undefined) entry.only_fans_comment = fields.only_fans_comment;
      if (fields.recommend_enabled !== undefined) entry.recommend_enabled = fields.recommend_enabled;
      // Wave 5B 通用字段透传（weibo.post + toutiao.{article,video,post} + wechat.newspic）
      if (fields.super_topic !== undefined) entry.super_topic = fields.super_topic;
      if (fields.reward_enabled !== undefined) entry.reward_enabled = fields.reward_enabled;
      if (fields.cover_mode !== undefined) entry.cover_mode = fields.cover_mode;
      // Wave 6A 官方 API 国际渠道字段透传（youtube.video + x.post）
      for (const k of [
        'category_id', 'privacy_status', 'publish_at', 'made_for_kids',
        'default_language', 'default_audio_language', 'license', 'embeddable',
        'public_stats_viewable', 'notify_subscribers', 'playlist_id',
        'subtitles_language', 'subtitles_name',
        'thread', 'alt_texts', 'reply_settings', 'poll',
        'quote_tweet_id', 'in_reply_to_tweet_id', 'community_id', 'for_super_followers_only',
        'transport',
      ]) {
        if (fields[k] !== undefined) entry[k] = fields[k];
      }

      // Body file (convert Markdown -> platform HTML for longform auto slots;
      // materialize inline fields.body string into staging dir so all 16 drivers consume body_file unchanged)
      const jobFields = { ...s.fields };
      if (fields.body_file) {
        const srcBody = path.join(validation.bundle_root, fields.body_file);
        const isLongformMd =
          s.line === 'longform' &&
          s.automation !== 'manual' &&
          /\.(md|markdown)$/i.test(srcBody);
        if (isLongformMd) {
          const conv = convertLongformMarkdownBody({
            srcAbs: srcBody,
            targetId: s.target,
            title: entry.title,
          });
          if (conv.converted) {
            const bodyRel = `body/${s.slot}.html`;
            const dstBody = path.join(stageDir, bodyRel);
            fs.mkdirSync(path.dirname(dstBody), { recursive: true });
            fs.writeFileSync(dstBody, conv.html, 'utf8');
            entry.body = bodyRel;
            jobFields.body_file = bodyRel;
          } else {
            const ext = path.extname(fields.body_file) || '.md';
            const bodyRel = `body/${s.slot}${ext}`;
            linkFileSafe(srcBody, path.join(stageDir, bodyRel));
            entry.body = bodyRel;
            jobFields.body_file = bodyRel;
          }
        } else {
          const ext = path.extname(fields.body_file) || '.md';
          const bodyRel = `body/${s.slot}${ext}`;
          linkFileSafe(srcBody, path.join(stageDir, bodyRel));
          entry.body = bodyRel;
          jobFields.body_file = bodyRel;
        }
        delete jobFields.body;
      } else if (typeof fields.body === 'string' && fields.body.length > 0) {
        const trimmed = fields.body.trimStart();
        const looksHtml = s.line === 'longform' && /^<[a-z!]/i.test(trimmed);
        const ext = looksHtml ? '.html' : '.txt';
        const bodyRel = `body/${s.slot}${ext}`;
        const dstBody = path.join(stageDir, bodyRel);
        fs.mkdirSync(path.dirname(dstBody), { recursive: true });
        fs.writeFileSync(dstBody, fields.body, 'utf8');
        entry.body = bodyRel;
        jobFields.body_file = bodyRel;
        delete jobFields.body;
      }

      // Line-specific assets
      const jobAssets = {};
      if (s.line === 'image' && Array.isArray(assets.images)) {
        const mediaSub = 'media';
        for (let i = 0; i < assets.images.length; i++) {
          const item = assets.images[i];
          const ext = path.extname(item.path) || '.png';
          const rel = `${mediaSub}/img-${String(i + 1).padStart(2, '0')}${ext}`;
          linkFileSafe(item.abs, path.join(stageDir, rel));
          if (!sharedMediaRel.includes(rel)) sharedMediaRel.push(rel);
        }
        entry.media = mediaSub;
        entry.count = assets.images.length;
        jobAssets.media_dir = path.join(deliveryDir, mediaSub);
        jobAssets.images = sharedMediaRel.map((r) => path.join(deliveryDir, r));
        if (assets.document_file) {
          const dRel = `docs/${s.slot}${path.extname(assets.document_file.path) || '.txt'}`;
          linkFileSafe(assets.document_file.abs, path.join(stageDir, dRel));
          entry.document_file = dRel;
          jobAssets.document_file = path.join(deliveryDir, dRel);
        }
        if (assets.video) {
          const vRel = `video/${path.basename(assets.video.path)}`;
          linkFileSafe(assets.video.abs, path.join(stageDir, vRel));
          entry.video = vRel;
          jobAssets.video = path.join(deliveryDir, vRel);
        }
      } else if (s.line === 'video') {
        if (assets.video) {
          const vRel = `video/${path.basename(assets.video.path)}`;
          linkFileSafe(assets.video.abs, path.join(stageDir, vRel));
          const vProbe = probeMediaFile(assets.video.abs);
          entry.video = vRel;
          jobAssets.video = {
            path: path.join(deliveryDir, vRel),
            bytes: vProbe.size,
            mtimeMs: vProbe.mtimeMs,
            probe: { format: vProbe.format, container: vProbe.container },
          };
        }
        const coverEntries = [];
        for (const role of ['cover_3x4', 'cover_4x3', 'cover_16x9', 'cover']) {
          if (assets[role]) {
            const cRel = `covers/${s.slot}-${role}${path.extname(assets[role].path) || '.png'}`;
            linkFileSafe(assets[role].abs, path.join(stageDir, cRel));
            coverEntries.push(cRel);
            jobAssets[role] = path.join(deliveryDir, cRel);
          }
        }
        if (coverEntries.length) entry.covers = coverEntries;
        if (assets.subtitles && !entry.subtitles) {
          const sRel = `subtitles/${path.basename(assets.subtitles.path)}`;
          linkFileSafe(assets.subtitles.abs, path.join(stageDir, sRel));
          entry.subtitles = sRel;
          jobAssets.subtitles = path.join(deliveryDir, sRel);
        } else if (entry.subtitles) {
          const subEntryPath = typeof entry.subtitles === 'object' && entry.subtitles !== null
            ? String(entry.subtitles.path || entry.subtitles.file || '').trim()
            : String(entry.subtitles || '').trim();
          if (subEntryPath) {
            jobAssets.subtitles = path.isAbsolute(subEntryPath) ? subEntryPath : path.join(deliveryDir, subEntryPath);
          }
        }
        if (Array.isArray(fields.tags) && fields.tags.length) {
          if (s.key === 'toutiao' || s.key === 'toutiao-video' || s.slot === 'toutiao-video' || s.key === 'shipinhao' || s.slot === 'shipinhao') {
            entry.tags = fields.tags;
          } else {
            const tRel = `tags/${s.slot}.txt`;
            const tAbs = path.join(stageDir, tRel);
            fs.mkdirSync(path.dirname(tAbs), { recursive: true });
            fs.writeFileSync(tAbs, fields.tags.join('\n') + '\n', 'utf8');
            entry.tags = tRel;
          }
        }
      } else if (s.line === 'longform') {
        if (assets.cover) {
          const cRel = `covers/${s.slot}${path.extname(assets.cover.path) || '.png'}`;
          linkFileSafe(assets.cover.abs, path.join(stageDir, cRel));
          entry.cover = cRel;
          jobAssets.cover = path.join(deliveryDir, cRel);
        }
        if (Array.isArray(assets.covers) && assets.covers.length) {
          const covRels = [];
          for (let ci = 0; ci < assets.covers.length; ci++) {
            const cov = assets.covers[ci];
            const cRel = `covers/${s.slot}-${String(ci + 1).padStart(2, '0')}${path.extname(cov.path) || '.png'}`;
            linkFileSafe(cov.abs, path.join(stageDir, cRel));
            covRels.push(cRel);
          }
          entry.covers = covRels;
          jobAssets.covers = covRels.map((r) => path.join(deliveryDir, r));
        }
        if (assets.header_image) {
          const hRel = `covers/${s.slot}-header${path.extname(assets.header_image.path) || '.png'}`;
          linkFileSafe(assets.header_image.abs, path.join(stageDir, hRel));
          entry.header_image = hRel;
          jobAssets.header_image = path.join(deliveryDir, hRel);
        }
        if (Array.isArray(assets.inline_images) && assets.inline_images.length) {
          for (const im of assets.inline_images) {
            const rel = `media-longform/${path.basename(im.path)}`;
            linkFileSafe(im.abs, path.join(stageDir, rel));
          }
          entry.media = 'media-longform';
          jobAssets.media_dir = path.join(deliveryDir, 'media-longform');
          // 登记顺序 = 正文出现顺序（契约）→ 原样交给驱动。知乎专栏文章靠它决定「第 k 张正文图传哪个文件」；
          // 只给目录的话，驱动只能按文件名排序去猜顺序。
          jobAssets.inline_images = assets.inline_images.map((im) => path.join(deliveryDir, 'media-longform', path.basename(im.path)));
        }
        if (Array.isArray(assets.cards) && assets.cards.length) {
          for (const c of assets.cards) {
            linkFileSafe(c.abs, path.join(stageDir, `cards/${path.basename(c.path)}`));
          }
          entry.cards = 'cards';
        }
        if (assets.cards_manifest) {
          linkFileSafe(assets.cards_manifest.abs, path.join(stageDir, 'cards-xhs.json'));
          entry.cardsManifest = 'cards-xhs.json';
        }
      }

      // Emit canonical job.json for auto slots
      if (s.automation !== 'manual') {
        const resv = reservationBySlot.get(s.slot);
        const attempt = resv?.attempt || 1;
        const jobId = resv?.job_id || `job_${s.slot}`;
        const jobRel = `jobs/${s.slot}.attempt${attempt}.job.json`;
        const receiptRel = `.ego-out/${s.slot}.attempt${attempt}.receipt.json`;
        const jobAbs = path.join(stageDir, jobRel);
        const receiptAbs = path.join(deliveryDir, receiptRel);
        receiptPaths[s.slot] = receiptAbs;
        const targetSpec = getTargetSpec(s.target);
        const requiredFields = [
          ...Object.entries(targetSpec?.fields || {})
            .filter(([, fieldSpec]) => fieldSpec?.status === 'required')
            .map(([field]) => field),
          ...Object.entries(targetSpec?.assets || {})
            .filter(([, assetSpec]) => assetSpec?.status === 'required')
            .map(([field]) => field),
        ];
        const providedFields = [
          ...Object.keys(s.fields || {}),
          ...Object.keys(s.assets || {}),
        ];
        writeJobFile(jobAbs, {
          contract_version: '1.0',
          run_id: runId,
          job_id: jobId,
          attempt,
          input_digest: s.input_digest,
          target: s.target,
          slot: s.slot,
          source_id: plan.source_id,
          content_key: plan.content_id,
          delivery_id: plan.delivery_id,
          account_id: resv?.account_id || '',
          transport: s.transport,
          allowed_endpoint: s.endpoint,
          assets: jobAssets,
          fields: jobFields,
          field_sources: s.field_sources,
          required_fields: requiredFields,
          provided_fields: providedFields,
          receipt_file: receiptAbs,
        });
        entry.jobFile = path.join(deliveryDir, jobRel);
      }

      compatPlatforms.push(entry);
    }

    const compatYaml = {
      schema: 1,
      delivery: plan.delivery_id,
      title: compatPlatforms.find((p) => p.title)?.title || plan.content_id,
      source: {
        id: plan.source_id,
        content_key: plan.content_id,
        project: validation.project || plan.source_id,
        path: validation.bundle_root.replace(/\\/g, '/'),
      },
      scheduled: todayShanghai(),
      reviewed_by_human: true,
      bundle_revision: plan.revision,
      bundle_digest: plan.bundle_digest,
      images: sharedMediaRel,
      platforms: compatPlatforms,
    };
    fs.writeFileSync(path.join(stageDir, 'delivery.yaml'), YAML.stringify(compatYaml, { lineWidth: 120 }), 'utf8');

    if (fs.existsSync(deliveryDir)) {
      fs.rmSync(deliveryDir, { recursive: true, force: true });
    }
    fs.renameSync(stageDir, deliveryDir);

    // Ensure delivery + slots exist in source ledger atomically
    batchUpdateLedger(
      plan.source_id,
      (doc) => {
        let d = doc.deliveries.find((x) => x?.delivery === plan.delivery_id);
        if (!d) {
          d = {
            delivery: plan.delivery_id,
            title: compatYaml.title,
            source_id: plan.source_id,
            content_key: plan.content_id,
            scheduled: compatYaml.scheduled,
            reviewed_by_human: true,
            platforms: [],
          };
          doc.deliveries.push(d);
        }
        if (!Array.isArray(d.platforms)) d.platforms = [];
        for (const p of compatPlatforms) {
          if (d.platforms.some((x) => x.key === p.slot)) continue;
          d.platforms.push({
            key: p.slot,
            label: p.label,
            status: p.automation === 'manual' ? 'manual-handoff' : 'pending',
            url: '',
            title_hint: p.title || compatYaml.title,
            published_at: '',
            source: p.automation === 'manual' ? 'manual' : 'publish',
            note: p.automation === 'manual' ? '人工备料（标准包）' : '',
            ...(p.line === 'video' ? { line: 'video' } : {}),
            ...(p.line === 'longform' ? { line: 'longform' } : {}),
          });
        }
        return { ok: true };
      },
      { ledgersDir }
    );

    return { deliveryDir, receiptPaths };
  } catch (e) {
    try {
      if (fs.existsSync(stageDir)) fs.rmSync(stageDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    throw e;
  }
}

/**
 * Submit a v1 publish.json bundle through the unified validation, planning,
 * reservation, materialization, execution, and ledger settlement pipeline.
 */
export async function submitBundle({
  bundlePath,
  targets = null,
  sourceId = '',
  mode = 'review',
  dryRun = false,
  checkOnly = false,
  stateless = false,
  deliveriesDir = DEFAULT_DELIVERIES_DIR,
  ledgersDir,
  accountsPath,
  sourcesPath = DEFAULT_SOURCES_PATH,
  schemasDir = DEFAULT_SCHEMAS_DIR,
  catalogPath = DEFAULT_CATALOG_PATH,
  allowRepeat = false,
  force = false,
  _runSlot,
  _probeRunner,
  _larkSender,
  _loginCheck,
  _checkLogin,
  preflightLogin = false,
} = {}) {
  const timer = createRunTimer();
  const isStateless = Boolean(stateless || process.env.OP_STATELESS === '1');
  const hadStatelessEnv = Object.prototype.hasOwnProperty.call(process.env, 'OP_STATELESS');
  const prevStatelessEnv = process.env.OP_STATELESS;
  let statelessRoot = '';

  if (allowRepeat || force) {
    return {
      ok: false,
      code: 'INVALID_ARGS',
      exit_code: 2,
      run_id: timer.runId,
      error: '红线 6：submit 禁止传 allowRepeat 或 force 绕过防重或交割护栏',
      next_action: 'FIX_COMMAND_AND_RETRY',
      next_command: '',
      timing: timer.snapshot(),
    };
  }

  if (isStateless) {
    process.env.OP_STATELESS = '1';
  }

  try {
    const absBundle = resolvePublishJsonPath(bundlePath);
    const bundleRoot = fs.existsSync(absBundle) ? path.dirname(absBundle) : '';
    // Never reserve slots, materialize or contact platforms for an isolated eval.
    if (!dryRun && !checkOnly && bundleRoot) {
      const roots = [bundleRoot, path.dirname(fs.realpathSync(absBundle))];
      if (roots.some((root) =>
        root.toLowerCase().split(path.sep).includes('.operation-eval') ||
        fs.existsSync(path.join(root, 'eval-case.json'))
      )) {
        return {
          ok: false, code: 'EVAL_ONLY', exit_code: 11, run_id: timer.runId,
          error: '评估样本只供离线校验和模拟提交。请使用 submit --mode review --dry-run。',
          next_action: 'REPORT_AND_STOP', next_command: '', timing: timer.snapshot(),
        };
      }
    }
    const sourceAuth = isStateless && !sourceId
      ? { managed: false, sourceCfg: null, sourceId: 'external' }
      : resolveTrustedSource({ sourceId, bundleRoot, sourcesPath });
    if (sourceId && !sourceAuth.managed) {
      return {
        ok: false,
        code: 'INVALID_ARGS',
        exit_code: 2,
        run_id: timer.runId,
        error: sourceAuth.reason || `未知源 "${sourceId}"`,
        next_action: 'FIX_COMMAND_AND_RETRY',
        next_command: '',
        timing: timer.snapshot(),
      };
    }

    const catalog = readCatalog({ catalogPath });
    const valT0 = Date.now();
    const validation = validateBundle(absBundle, {
      targetsFilter: targets,
      sourceCfg: sourceAuth.sourceCfg,
      schemasDir,
      catalog,
      stateless: isStateless,
    });
    timer.markStage('validate', Date.now() - valT0);

    // In stateless mode, isolate ALL staging deliveries & ledgers under PUBLISH_KIT_HOME/.stateless-runs/<runId>
    // (falling back to OS temp dir only when PUBLISH_KIT_HOME is unset) so shared %TEMP% is not polluted.
    let effDeliveriesDir = deliveriesDir;
    let effLedgersDir = ledgersDir;
    if (isStateless && !dryRun && !checkOnly) {
      const pkHome = typeof process.env.PUBLISH_KIT_HOME === 'string' ? process.env.PUBLISH_KIT_HOME.trim() : '';
      if (pkHome) {
        statelessRoot = path.join(path.resolve(pkHome), '.stateless-runs', timer.runId);
        fs.mkdirSync(statelessRoot, { recursive: true });
      } else {
        statelessRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'op-stateless-'));
      }
      effDeliveriesDir = path.join(statelessRoot, 'deliveries');
      effLedgersDir = path.join(statelessRoot, 'ledgers');
      fs.mkdirSync(effDeliveriesDir, { recursive: true });
      fs.mkdirSync(effLedgersDir, { recursive: true });
    }

    const plan = compileExecutionPlan({
      validation,
      sourceAuth,
      requestedTargets: targets,
      requestedMode: mode,
      ledgersDir: effLedgersDir,
      schemasDir,
      catalog,
    });

    if (!plan.ok && plan.code === 'INVALID_ARGS') {
      return {
        ok: false,
        code: 'INVALID_ARGS',
        exit_code: 2,
        run_id: timer.runId,
        schema_version: validation.schema_version || '1.0',
        stateless: isStateless,
        error: plan.error,
        next_action: 'FIX_COMMAND_AND_RETRY',
        next_command: '',
        timing: timer.snapshot(),
      };
    }

    // Whole-bundle structural failure (unknown version, duplicate key, publish_mode, broken manifest)
    const bundleFatal = (validation.issues || []).filter(
      (x) => x.severity === 'error' && (x.target === '_bundle' || x.target === '_common')
    );
    if (bundleFatal.length) {
      return {
        ok: false,
        code: validation.code || 'VALIDATE_FAILED',
        exit_code: 11,
        run_id: timer.runId,
        schema_version: validation.schema_version || '',
        stateless: isStateless,
        source: plan.source_id,
        delivery: plan.delivery_id,
        requested_mode: plan.requested_mode,
        issues: validation.issues,
        diagnosis: bundleFatal.map((x) => `${x.field_path}: ${x.fix_hint || x.rule}`).join('；'),
        next_action: 'FIX_BUNDLE_AND_RETRY',
        next_command: isStateless ? '' : `publish-kit validate ${absBundle} --json`,
        timing: timer.snapshot(),
      };
    }

    // Dry-run: zero writes, zero reservations, zero network calls
    if (dryRun) {
      return {
        ok: true,
        code: 'DRY_RUN_OK',
        exit_code: 0,
        run_id: timer.runId,
        schema_version: plan.schema_version,
        stateless: isStateless,
        has_manifest: Boolean(validation.has_manifest),
        source: plan.source_id,
        managed: plan.managed,
        delivery: plan.delivery_id,
        revision: plan.revision,
        bundle_digest: plan.bundle_digest,
        requested_mode: plan.requested_mode,
        effective_endpoints: plan.effective_endpoints,
        plan_slots: plan.plan_slots.map((s) => ({
          target: s.target,
          slot: s.slot,
          transport: s.transport,
          endpoint: s.endpoint,
          side_effect: s.side_effect_note,
        })),
        manual_slots: plan.manual_slots.map((s) => s.slot),
        blocked_slots: plan.blocked_slots,
        excluded_targets: plan.excluded_targets,
        issues: validation.issues,
        next_action: 'NONE',
        next_command: '',
        timing: timer.snapshot(),
      };
    }

    // Read-only duplicate check (also used for --check-only; skipped against real ledger when stateless)
    const dupSkipped = [];
    const runnable = [];
    for (const s of plan.plan_slots) {
      if (isStateless) {
        runnable.push(s);
        continue;
      }
      const dup = checkNotRepeated(plan.source_id, plan.content_id, s.slot, {
        delivery: plan.delivery_id,
        ledgersDir: effLedgersDir,
        line: s.line,
        sourcePlatforms: sourceAuth.sourceCfg?.platforms || [],
      });
      if (!dup.ok) {
        if (dup.ambiguous) {
          plan.blocked_slots.push({ target: s.target, slot: s.slot, reason: dup.reason });
        } else {
          dupSkipped.push({ target: s.target, slot: s.slot, status: dup.blockers?.[0]?.status || 'filled' });
        }
        continue;
      }
      runnable.push(s);
    }

    if (checkOnly) {
      const allAutoBlocked = plan.plan_slots.length > 0 && runnable.length === 0 && dupSkipped.length === 0;
      const ok = !allAutoBlocked && (runnable.length > 0 || plan.manual_slots.length > 0 || dupSkipped.length > 0);
      return {
        ok,
        code: ok ? 'CHECK_ONLY_OK' : 'PREFLIGHT_FAILED',
        exit_code: ok ? 0 : 11,
        run_id: timer.runId,
        schema_version: plan.schema_version,
        stateless: isStateless,
        has_manifest: Boolean(validation.has_manifest),
        source: plan.source_id,
        delivery: plan.delivery_id,
        revision: plan.revision,
        requested_mode: plan.requested_mode,
        effective_endpoints: plan.effective_endpoints,
        dup_skipped: dupSkipped,
        blocked_slots: plan.blocked_slots,
        manual_slots: plan.manual_slots.map((s) => s.slot),
        issues: validation.issues,
        next_action: ok ? 'NONE' : 'FIX_BUNDLE_AND_RETRY',
        next_command: '',
        timing: timer.snapshot(),
      };
    }

    // All slots already touched and no manual slots remaining -> DUPLICATE_BLOCKED
    if (runnable.length === 0 && dupSkipped.length > 0 && plan.manual_slots.length === 0 && plan.blocked_slots.length === 0) {
      return {
        ok: false,
        code: 'DUPLICATE_BLOCKED',
        exit_code: 12,
        run_id: timer.runId,
        schema_version: plan.schema_version,
        stateless: isStateless,
        source: plan.source_id,
        delivery: plan.delivery_id,
        revision: plan.revision,
        requested_mode: plan.requested_mode,
        effective_endpoints: plan.effective_endpoints,
        dup_skipped: dupSkipped,
        slots: emptySlotsBuckets(),
        diagnosis: `全部目标槽位已触达（${dupSkipped.map((d) => `${d.slot}:${d.status}`).join(', ')}）`,
        next_action: 'REPORT_AND_STOP',
        next_command: `publish-kit status --source ${plan.source_id} --json`,
        timing: timer.snapshot(),
      };
    }

    // Optional speedup: login gate BEFORE heavy materialization
    const needBrowser = runnable.some((s) => s.transport !== 'api' && !s.isApi);
    const loginChecker = _checkLogin || _loginCheck;
    if (
      needBrowser &&
      (preflightLogin ||
        process.env.OP_SPEEDUP_PREFLIGHT_LOGIN === '1' ||
        process.env.OP_SPEEDUP_LOGIN_PRECHECK === '1' ||
        typeof loginChecker === 'function')
    ) {
      const docRes = typeof loginChecker === 'function'
        ? await loginChecker(runnable.filter((s) => s.transport !== 'api' && !s.isApi).map((s) => s.platform))
        : await runDoctor({ login: true, offline: false });
      if (docRes && docRes.ok === false && docRes.login_expired) {
        return {
          ok: false,
          code: 'LOGIN_REQUIRED',
          exit_code: 10,
          run_id: timer.runId,
          schema_version: plan.schema_version,
          stateless: isStateless,
          source: plan.source_id,
          delivery: plan.delivery_id,
          diagnosis: docRes.error || '部分平台登录态已失效，请先在 ego lite 窗口扫码登录',
          next_action: 'ASK_USER_LOGIN',
          next_command: 'publish-kit doctor --login --json',
          timing: timer.snapshot(),
        };
      }
    }

    // Atomic pre-execution slot reservation (isolated in effLedgersDir when stateless)
    const resT0 = Date.now();
    const resv = reserveSlotsAtomic({
      sourceId: plan.source_id,
      contentKey: plan.content_id,
      deliveryId: plan.delivery_id,
      slots: [
        ...runnable.map((s) => ({
          slot: s.slot,
          key: s.key,
          line: s.line,
          target: s.target,
          scheduleAt: s.fields?.schedule_at || '',
          manual: false,
        })),
        ...plan.manual_slots.map((s) => ({ slot: s.slot, key: s.key, line: s.line, manual: true })),
      ],
      ledgersDir: effLedgersDir,
      runId: timer.runId,
      sourcePlatforms: sourceAuth.sourceCfg?.platforms || [],
    });
    timer.markStage('reserve', Date.now() - resT0);

    const reservationBySlot = new Map((resv.reserved || []).map((r) => [r.slot, r]));
    for (const s of resv.skipped_duplicate || []) {
      dupSkipped.push({ slot: s.slot, status: s.status });
    }
    for (const s of resv.skipped_in_flight || []) {
      dupSkipped.push({ slot: s.slot, status: s.status });
    }
    for (const b of resv.blocked_ambiguous || []) {
      plan.blocked_slots.push({ slot: b.slot, reason: b.reason });
    }

    const activeSlots = runnable.filter((s) => reservationBySlot.has(s.slot));
    if (!activeSlots.length && !plan.manual_slots.length) {
      const isDup = dupSkipped.length > 0 && plan.blocked_slots.length === 0;
      return {
        ok: !isDup && plan.blocked_slots.length === 0,
        code: isDup ? 'DUPLICATE_BLOCKED' : plan.blocked_slots.length ? 'PLAN_BLOCKED' : 'NO_SLOTS',
        exit_code: isDup ? 12 : plan.blocked_slots.length ? 11 : 0,
        run_id: timer.runId,
        schema_version: plan.schema_version,
        stateless: isStateless,
        source: plan.source_id,
        delivery: plan.delivery_id,
        revision: plan.revision,
        requested_mode: plan.requested_mode,
        effective_endpoints: plan.effective_endpoints,
        dup_skipped: dupSkipped,
        blocked_slots: plan.blocked_slots,
        slots: emptySlotsBuckets(),
        next_action: 'REPORT_AND_STOP',
        next_command: '',
        timing: timer.snapshot(),
      };
    }

    // Materialize delivery snapshot & ledger entry (inside OS temp when stateless)
    const matT0 = Date.now();
    const existingDeliveryDir = path.join(effDeliveriesDir, plan.delivery_id);
    let deliveryDir = existingDeliveryDir;
    let receiptPaths = {};
    if (!(!activeSlots.length && dupSkipped.length > 0 && fs.existsSync(existingDeliveryDir))) {
      const matPlan = { ...plan, plan_slots: activeSlots };
      const mat = materializeCompiledDelivery({
        plan: matPlan,
        validation,
        deliveriesDir: effDeliveriesDir,
        ledgersDir: effLedgersDir,
        reservationBySlot,
        runId: timer.runId,
      });
      deliveryDir = mat.deliveryDir;
      receiptPaths = mat.receiptPaths;
    }
    timer.markStage('materialize', Date.now() - matT0);

    const buckets = emptySlotsBuckets();
    for (const m of plan.manual_slots) buckets.manual.push(m.slot);

    if (!activeSlots.length) {
      return {
        ok: plan.blocked_slots.length === 0,
        code: plan.blocked_slots.length ? 'PARTIAL_MANUAL_WITH_BLOCKED' : 'MANUAL_HANDOFF_ONLY',
        exit_code: plan.blocked_slots.length ? 11 : 0,
        run_id: timer.runId,
        schema_version: plan.schema_version,
        stateless: isStateless,
        source: plan.source_id,
        delivery: plan.delivery_id,
        delivery_dir: deliveryDir,
        ...(statelessRoot ? { staging_dir: statelessRoot } : {}),
        revision: plan.revision,
        requested_mode: plan.requested_mode,
        effective_endpoints: plan.effective_endpoints,
        slots: buckets,
        blocked_slots: plan.blocked_slots,
        dup_skipped: dupSkipped,
        receipt_paths: receiptPaths,
        next_action: 'MANUAL_PUBLISH_AND_BACKFILL',
        next_command: isStateless ? '' : `publish-kit links --delivery ${plan.delivery_id} --list --json`,
        timing: timer.snapshot(),
      };
    }

    const pubRes = await publishAll({
      deliveryId: plan.delivery_id,
      sourceId: plan.source_id,
      platforms: activeSlots.map((s) => s.slot),
      deliveriesDir: effDeliveriesDir,
      ledgersDir: effLedgersDir,
      accountsPath,
      timer,
      runId: timer.runId,
      silent: true,
      skipProbe: Boolean(_runSlot && !_probeRunner),
      _preReserved: reservationBySlot,
      _runSlot,
      _probeRunner,
    });

    for (const r of pubRes.results || []) {
      if (!r.ok && r.ledgerStatus === 'pending') buckets.returned.push(r.slot);
      else if (!r.ok) buckets.failed.push(r.slot);
      else if (r.outcome === 'published') buckets.auto_published.push(r.slot);
      else if (r.outcome === 'scheduled') buckets.scheduled.push(r.slot);
      else if (r.outcome === 'sent_unconfirmed' || r.sentUnconfirmed) buckets.sent_unconfirmed.push(r.slot);
      else buckets.wait_human.push(r.slot);
    }

    // Wave 2E-1: merge publishAll-level skip/block outcomes so no slot is ever silently dropped.
    const mergeBySlot = (base, extra) => {
      const seen = new Set(base.map((x) => x.slot));
      const out = [...base];
      for (const item of extra || []) {
        if (!item || !item.slot || seen.has(item.slot)) continue;
        seen.add(item.slot);
        out.push(item);
      }
      return out;
    };
    const mergedBlocked = mergeBySlot(plan.blocked_slots, pubRes.blocked_slots);
    const mergedDupSkipped = mergeBySlot(dupSkipped, pubRes.dup_skipped);
    const mergedNotAuto = Array.isArray(pubRes.not_auto) ? pubRes.not_auto : [];
    const mergedRetired = Array.isArray(pubRes.skipped_retired) ? pubRes.skipped_retired : [];

    const executedSet = new Set((pubRes.results || []).map((r) => r.slot));
    const blockedReasonMap = new Map(mergedBlocked.map((b) => [b.slot, b.reason || 'blocked']));
    const dupReasonMap = new Map(mergedDupSkipped.map((d) => [d.slot, `duplicate:${d.status || 'touched'}`]));
    const notAutoReasonMap = new Map(mergedNotAuto.map((n) => [n.slot, n.reason || 'not_auto']));
    const retiredSet = new Set(mergedRetired);

    const droppedSlots = [];
    for (const s of activeSlots) {
      if (executedSet.has(s.slot)) continue;
      const reason =
        blockedReasonMap.get(s.slot) ||
        dupReasonMap.get(s.slot) ||
        notAutoReasonMap.get(s.slot) ||
        (retiredSet.has(s.slot) ? 'retired' : 'dropped_before_execute');
      droppedSlots.push({ target: s.target, slot: s.slot, reason });
      // Wave 6A-fix (D2): release pre-execution reservation for any slot dropped/blocked before running
      // so .reservations.json never leaks a stale status="reserved" entry!
      const resvEntry = reservationBySlot.get(s.slot);
      if (resvEntry) {
        try {
          settleSlotAtomic({
            sourceId: plan.source_id,
            deliveryId: plan.delivery_id,
            slotKey: s.slot,
            status: 'pending',
            sideEffect: 'none',
            hasPlatformSideEffect: false,
            reservationId: resvEntry.reservation_id,
            note: reason,
            ledgersDir: effLedgersDir,
            runId: timer.runId,
          });
        } catch {
          /* best-effort release */
        }
      }
    }
    const dropReasonSummary = droppedSlots.length
      ? droppedSlots.map((d) => `${d.slot}: ${d.reason}`).join('；')
      : '';

    // Wave 6D (F5): clean up copied heavy media/video staging blobs after slot execution finishes
    // (unless OP_KEEP_STAGE=1), keeping lightweight receipts referenced by receipt_paths.
    if (isStateless && statelessRoot && process.env.OP_KEEP_STAGE !== '1') {
      for (const sub of ['media', 'video', 'covers', 'media-longform', 'cards']) {
        const p = path.join(deliveryDir, sub);
        try {
          if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
        } catch {
          /* best-effort cleanup */
        }
      }
    }

    const hasBlocked = mergedBlocked.length > 0;
    const anyActiveOutcome = Boolean(
      buckets.auto_published.length ||
        buckets.scheduled.length ||
        buckets.wait_human.length ||
        buckets.manual.length ||
        buckets.sent_unconfirmed.length
    );
    const zeroExecuted = (pubRes.results || []).length === 0;
    const allApiDryRun =
      !zeroExecuted &&
      (pubRes.results || []).every((r) => r.ok && String(r.code || '') === 'API_DRY_RUN_READY');

    let exitCode = pubRes.exitCode || 0;
    let code = pubRes.code || 'COMPLETED';
    if (exitCode === 0) {
      if (zeroExecuted && hasBlocked && !anyActiveOutcome) {
        code = 'PLAN_BLOCKED';
        exitCode = 11;
      } else if (hasBlocked && anyActiveOutcome) {
        code = 'PARTIAL_BLOCKED_AND_COMPLETED';
      } else if (allApiDryRun && !buckets.manual.length) {
        code = 'API_DRY_RUN_READY';
      } else if (buckets.auto_published.length && !buckets.wait_human.length && !buckets.manual.length) {
        code = 'AUTO_PUBLISHED';
      } else if (buckets.wait_human.length) {
        code = 'HANDOFF_READY';
      } else if (buckets.manual.length) {
        code = 'MANUAL_HANDOFF_ONLY';
      } else if (zeroExecuted && !anyActiveOutcome) {
        code = 'NO_SLOTS';
      }
    }

    const nextAction =
      exitCode === 10
        ? code === 'CREDENTIALS_REQUIRED'
          ? 'CONFIGURE_API_CREDENTIALS'
          : 'ASK_USER_LOGIN'
        : exitCode !== 0
          ? pubRes.summary?.succeeded > 0
            ? 'PARTIAL_FAILURE_REPORT_AND_STOP'
            : 'REPORT_AND_STOP'
          : code === 'API_DRY_RUN_READY'
            ? 'REPORT_AND_STOP'
            : buckets.wait_human.length || buckets.manual.length
              ? 'HANDOFF_TO_HUMAN'
              : buckets.sent_unconfirmed.length
                ? 'HUMAN_CHECK_SENT_UNCONFIRMED'
                : code === 'NO_SLOTS' || (zeroExecuted && !anyActiveOutcome)
                  ? 'REPORT_AND_STOP'
                  : 'COLLECT_LINKS_LATER';

    const notClean = (pubRes.summary?.notClean || []).filter((s) => !buckets.failed.includes(s) && !buckets.returned.includes(s));
    const slotReports = {};
    for (const r of pubRes.results || []) {
      if (r.report_full || r.report) slotReports[r.slot] = r.report_full || r.report;
    }

    // Wave 2E-1: never emit receipt_paths for dropped/unexecuted slots (or missing failed receipts).
    const failedSet = new Set(buckets.failed);
    const droppedSet = new Set(droppedSlots.map((d) => d.slot));
    const effectiveReceiptPaths = Object.fromEntries(
      Object.entries(receiptPaths).filter(([slot, p]) => {
        if (droppedSet.has(slot)) return false;
        if (failedSet.has(slot) && !(p && fs.existsSync(p))) return false;
        return Boolean(p);
      })
    );

    const nextCommand =
      isStateless || code === 'NO_SLOTS' || nextAction === 'REPORT_AND_STOP'
        ? ''
        : `publish-kit status --source ${plan.source_id} --json`;

    return {
      ok: exitCode === 0 && !hasBlocked,
      code,
      exit_code: exitCode !== 0 ? exitCode : hasBlocked ? 20 : 0,
      run_id: timer.runId,
      schema_version: plan.schema_version,
      stateless: isStateless,
      has_manifest: Boolean(validation.has_manifest),
      source: plan.source_id,
      managed: plan.managed,
      delivery: plan.delivery_id,
      delivery_dir: deliveryDir,
      ...(statelessRoot ? { staging_dir: statelessRoot } : {}),
      revision: plan.revision,
      bundle_digest: plan.bundle_digest,
      requested_mode: plan.requested_mode,
      effective_endpoints: plan.effective_endpoints,
      slots: buckets,
      results: pubRes.results || [],
      not_clean: notClean.length ? notClean : undefined,
      returned_to_queue: buckets.returned.length ? pubRes.summary?.returnedToQueue || [] : undefined,
      slot_reports: Object.keys(slotReports).length ? slotReports : undefined,
      blocked_slots: mergedBlocked,
      dup_skipped: mergedDupSkipped,
      ...(droppedSlots.length ? { dropped_slots: droppedSlots, drop_reason: dropReasonSummary } : {}),
      receipt_paths: effectiveReceiptPaths,
      logs: pubRes.logs || [],
      next_action: nextAction,
      next_command: nextCommand,
      timing: pubRes.timing || timer.snapshot(),
    };
  } finally {
    if (isStateless) {
      if (hadStatelessEnv) process.env.OP_STATELESS = prevStatelessEnv;
      else delete process.env.OP_STATELESS;
    }
  }
}
