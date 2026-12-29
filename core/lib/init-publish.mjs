#!/usr/bin/env node
// 06_tools/lib/init-publish.mjs — Zero-friction minimal v2 single-file publish.json starter generator
//
// Usage:
//   node 06_tools/lib/init-publish.mjs --targets weibo.post,x.post [--out publish.json]
//   (also exported to publish-kit as `publish-kit init --targets <csv> [--out <file>]`)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTargetSpecs, DEFAULT_SCHEMAS_DIR } from './schema-loader.mjs';
import { primaryCoverRoles } from './registry.mjs';

export function buildMinimalV2PublishJson(targetIds, { schemasDir = DEFAULT_SCHEMAS_DIR } = {}) {
  const specs = loadTargetSpecs({ schemasDir });
  const ids = (Array.isArray(targetIds) ? targetIds : String(targetIds || '').split(','))
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  if (!ids.length) {
    throw new Error('At least one target id is required (--targets <csv>)');
  }

  const targets = {};
  const unknown = [];
  for (const tid of ids) {
    const spec = specs.get(tid);
    if (!spec) {
      unknown.push(tid);
      continue;
    }
    const fields = {};
    const assets = {};
    const fSpec = spec.fields || {};
    const aSpec = spec.assets || {};

    if (fSpec.title?.status === 'required' || (spec.line === 'longform' && fSpec.title) || tid === 'youtube.video') {
      const maxLen = fSpec.title?.max_len || 30;
      fields.title = 'Sample Title'.slice(0, maxLen);
    }
    if (tid === 'shipinhao.video') fields.short_title = 'Sample Title';
    if (tid === 'bilibili.video') {
      fields.title = 'Sample Title';
      fields.tags = ['Sample'];
    }
    if (fSpec.body || fSpec.body_file) {
      fields.body =
        spec.line === 'longform'
          ? 'Sample draft content for stateless preview. '.repeat(20).trim()
          : 'Sample post text for stateless review.';
    }
    if (aSpec.images?.status === 'required') {
      assets.images = ['media/img-01.png'];
    }
    if (aSpec.video?.status === 'required') {
      assets.video = 'media/clip.mp4';
    }
    const [cover] = primaryCoverRoles(spec.legacy_slot, tid === 'wechat.article' ? 'api' : spec.default_transport);
    if (cover) assets[cover] = tid === 'zhihu.video' ? 'media/cover-16x9.png' : 'media/' + cover + '.png';
    if (tid === 'youtube.video') {
      fields.privacy_status = 'private';
    }

    const entry = { enabled: true, fields };
    if (Object.keys(assets).length > 0) entry.assets = assets;
    targets[tid] = entry;
  }

  if (unknown.length) {
    throw new Error(`Unknown target(s): ${unknown.join(', ')}`);
  }

  return {
    schema_version: '2.0',
    common: {},
    targets,
  };
}

export function writeMinimalV2PublishJson({ targets, outPath = 'publish.json', schemasDir = DEFAULT_SCHEMAS_DIR } = {}) {
  const doc = buildMinimalV2PublishJson(targets, { schemasDir });
  const absOut = path.resolve(String(outPath || 'publish.json'));
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  fs.writeFileSync(absOut, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  const required_files = Object.entries(doc.targets).flatMap(([target, entry]) =>
    Object.entries(entry.assets || {}).flatMap(([key, files]) => [files].flat().map((file) => ({
      target, field_path: 'targets.' + target + '.assets.' + key, file,
      present: fs.existsSync(path.resolve(path.dirname(absOut), file)),
    })))
  );
  return { ok: true, outPath: absOut, targets: Object.keys(doc.targets), required_files, doc };
}

function parseCliArgs(argv) {
  const out = { targets: '', outPath: 'publish.json', help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--targets') out.targets = argv[++i] || '';
    else if (a === '--out') out.outPath = argv[++i] || 'publish.json';
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`Unknown flag: ${a}`);
  }
  return out;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
})();

if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log('Usage: node 06_tools/lib/init-publish.mjs --targets <csv> [--out <file>]');
      process.exit(0);
    }
    const res = writeMinimalV2PublishJson({ targets: opts.targets, outPath: opts.outPath });
    console.log(`✓ [INIT_OK] wrote ${res.outPath} (${res.targets.join(', ')})`);
  } catch (e) {
    console.error(`✗ [INIT_FAIL] ${e.message}`);
    process.exit(2);
  }
}
