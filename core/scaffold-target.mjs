#!/usr/bin/env node
// 06_tools/scaffold-target.mjs — Generate a new publish target scaffold (schema + driver + test)
//
// CLI:
//   node 06_tools/scaffold-target.mjs <platform>.<format> [--slot <slot>] [--url <upload_url>]
//        [--out-dir <dir>] [--dry-run] [--force] [--json]
//
// Safety:
//   - refuses to overwrite existing files unless --force
//   - target name must be <platform>.<format> (lowercase letters/digits/underscores, single dot)
//   - generated driver is review/handoff-only, uses clickVerified + verifySchedule,
//     and contains no bare mouse click calls
//   - --dry-run never writes and reports the planned files

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const WORKSPACE = path.resolve(TOOLS_DIR, '..');

export const TARGET_RE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
export const SLOT_RE = /^[a-z0-9][a-z0-9_-]*$/;

export function parseTargetId(raw) {
  const id = String(raw || '').trim();
  if (!TARGET_RE.test(id)) {
    throw new Error(`invalid target id "${id}": expected <platform>.<format> matching ${TARGET_RE}`);
  }
  const [platform, format] = id.split('.');
  return { target: id, platform, format };
}

export function normalizeSlot(rawSlot, platform, format) {
  const slot = String(rawSlot || `${platform}-${format}`).trim().toLowerCase();
  if (!SLOT_RE.test(slot)) {
    throw new Error(`invalid slot "${slot}": expected ${SLOT_RE}`);
  }
  return slot;
}

export function normalizeUrl(rawUrl) {
  const value = String(rawUrl || 'https://example.invalid/').trim();
  if (!value || /[\s'\\]/.test(value)) {
    throw new Error(`invalid url "${value}"`);
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`invalid url "${value}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`invalid url protocol "${parsed.protocol}": expected http(s)`);
  }
  return parsed.toString();
}

export function detectLayout(outDir) {
  const abs = path.resolve(outDir);
  const isKit =
    fs.existsSync(path.join(abs, 'core')) &&
    fs.existsSync(path.join(abs, 'platforms')) &&
    fs.existsSync(path.join(abs, 'schemas', 'targets'));
  if (isKit) {
    return {
      name: 'publish-kit',
      schemaDir: path.join(abs, 'schemas', 'targets'),
      driverDir: path.join(abs, 'platforms'),
      testDir: path.join(abs, 'tests'),
      schemaScriptPrefix: 'platforms/',
      libEntry: path.join(abs, 'lib', 'driver-contract.mjs'),
    };
  }
  return {
    name: 'workspace',
    schemaDir: path.join(abs, 'schemas', 'targets'),
    driverDir: path.join(abs, '.agents', 'skills', 'ego-publish', 'platforms'),
    testDir: path.join(abs, '06_tools', 'tests'),
    schemaScriptPrefix: 'platforms/',
    libEntry: path.join(abs, '.agents', 'skills', 'ego-publish', 'lib', 'driver-contract.mjs'),
  };
}

function shapeForFormat(format) {
  if (format === 'video') {
    return {
      line: 'video',
      contentType: 'video',
      asset: {
        video: {
          status: 'required',
          type: 'string',
          formats: ['mp4', 'mov', 'mkv'],
        },
      },
      assetControl: { id: 'video', label: 'Video upload', field: 'assets.video', skip: '- (required)' },
    };
  }
  if (format === 'article') {
    return {
      line: 'longform',
      contentType: 'longform',
      asset: {
        cover: {
          status: 'optional',
          type: 'string',
          formats: ['png', 'jpg', 'jpeg', 'webp'],
        },
      },
      assetControl: { id: 'cover', label: 'Cover upload', field: 'assets.cover', skip: 'zero-touch when unset' },
    };
  }
  return {
    line: 'image',
    contentType: 'image-text',
    asset: {
      images: {
        status: 'optional',
        type: 'string[]',
        min: 0,
        max: 9,
        formats: ['png', 'jpg', 'jpeg', 'webp'],
      },
    },
    assetControl: { id: 'images', label: 'Images upload', field: 'assets.images', skip: 'zero-touch when unset' },
  };
}

export function buildSchema({ target, platform, format, slot, url }) {
  const shape = shapeForFormat(format);
  return {
    target,
    platform,
    format,
    line: shape.line,
    content_type: shape.contentType,
    legacy_slot: slot,
    label: target,
    automation: 'auto',
    enabled: false,
    transports: ['ego-lite'],
    default_transport: 'ego-lite',
    endpoints: ['handoff'],
    script: `${slot}.mjs`,
    url,
    measured: 0,
    limits: {
      forbid_url: false,
      forbid_contact: true,
    },
    assets: shape.asset,
    fields: {
      title: {
        status: 'optional',
        type: 'string',
        nullable: true,
        readback: true,
        note: 'scaffold: implement selector and live verify before enabling',
      },
      body_file: {
        status: 'required',
        type: 'path',
        readback: true,
        note: 'scaffold: implement editor input and live verify before enabling',
      },
      schedule_at: {
        status: 'optional',
        type: 'string',
        nullable: true,
        readback: true,
        note: 'scaffold: read-only verify via shared verifySchedule, strict skip-unset, pending live verify',
      },
      ai_generated: {
        status: 'optional',
        type: 'boolean',
        readback: true,
        note: 'scaffold: declare-AI control, pending live probe',
      },
    },
    page_controls: [
      {
        id: 'title',
        label: 'Title',
        type: 'TODO title selector',
        location: 'TODO editor header',
        field: 'fields.title',
        status: 'unprobed',
        skip_unset: 'zero-touch when unset',
        verified_round: 'scaffold',
        notes: 'scaffold placeholder; probe selector, implement, then update status/round',
      },
      {
        id: 'body',
        label: 'Body',
        type: 'TODO body editor selector',
        location: 'TODO editor body',
        field: 'fields.body_file',
        status: 'unprobed',
        skip_unset: '- (required)',
        verified_round: 'scaffold',
        notes: 'scaffold placeholder; probe selector, implement, then update status/round',
      },
      {
        id: shape.assetControl.id,
        label: shape.assetControl.label,
        type: 'TODO file input selector',
        location: 'TODO upload panel',
        field: shape.assetControl.field,
        status: 'unprobed',
        skip_unset: shape.assetControl.skip,
        verified_round: 'scaffold',
        notes: 'scaffold placeholder; probe selector, implement, then update status/round',
      },
      {
        id: 'schedule_at',
        label: 'Schedule control',
        type: 'TODO schedule toggle/checkbox/modal selectors',
        location: 'TODO publish settings',
        field: 'fields.schedule_at',
        status: 'unprobed',
        skip_unset: 'zero-touch when unset',
        verified_round: 'scaffold',
        notes: 'scaffold placeholder; shared verifySchedule is read-only/cancel-only',
      },
      {
        id: 'ai_generated',
        label: 'AI declaration',
        type: 'TODO declaration control selector',
        location: 'TODO declaration area',
        field: 'fields.ai_generated',
        status: 'unprobed',
        skip_unset: 'zero-touch when unset',
        verified_round: 'scaffold',
        notes: 'scaffold placeholder; probe selector and live verify',
      },
      {
        id: 'publish_btn',
        label: 'Publish button',
        type: 'TODO publish button selector',
        location: 'TODO bottom action bar',
        field: '',
        status: 'forbidden_write',
        skip_unset: '-',
        verified_round: 'scaffold',
        notes: 'never clicked in review/handoff mode; no auto-publish until live verified',
      },
    ],
  };
}

export function buildDriver({ target, slot, url }) {
  const lines = [
    `// platforms/${slot}.mjs — ${target} fill driver scaffold (generated by scaffold-target.mjs)`,
    '//',
    '// REVIEW-ONLY SCAFFOLD:',
    '//   - fill form fields only; STOP BEFORE the publish button',
    '//   - optional fields are strict skip-unset (zero DOM writes when absent)',
    '//   - every click goes through clickVerified (never bare mouse clicks)',
    '//   - login walls fail fast with LOGIN_REQUIRED',
    '//   - handoff endpoint only; auto publish is rejected until live verified',
    '//',
    `// TODO before enabling ${target}:`,
    '//   1. replace SELECTORS placeholders with live-probed selectors',
    '//   2. implement fillScaffold field reads/writes and readback reporting',
    `//   3. update schemas/targets/${target}.json page_controls and regenerate matrix`,
    '',
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    'import {',
    '  readArgs,',
    '  requireArg,',
    '  log,',
    '  openSpaceAuto,',
    '  materialGuard,',
    '  abs,',
    '  runDriver,',
    '  markSideEffect,',
    '  createSlotFinisher,',
    "} from '../lib/runtime.mjs';",
    "import { clickVerified } from '../lib/click.mjs';",
    "import { verifySchedule } from '../lib/form-controls.mjs';",
    "import { loadDriverJob, createFieldsReport } from '../lib/driver-contract.mjs';",
    "import { assertNotRepeated, handoffPending, allowRepeatFlag } from '../lib/ledger.mjs';",
    "import * as cfg from '../lib/config.mjs';",
    '',
    `export const TARGET = '${target}';`,
    `export const STEP = '${slot}';`,
    `export const EDITOR_URL = '${url}';`,
    'export const REVIEW_ONLY = true;',
    '',
    'export const SELECTORS = {',
    "  title: 'TODO_TITLE_SELECTOR',",
    "  body: 'TODO_BODY_SELECTOR',",
    "  scheduleToggle: 'TODO_SCHEDULE_TOGGLE_SELECTOR',",
    "  scheduleCheckbox: 'TODO_SCHEDULE_CHECKBOX_SELECTOR',",
    "  scheduleModal: 'TODO_SCHEDULE_MODAL_SELECTOR',",
    "  scheduleCancel: 'TODO_SCHEDULE_CANCEL_SELECTOR',",
    "  scheduleConfirm: 'TODO_SCHEDULE_CONFIRM_SELECTOR',",
    '};',
    '',
    'export function loginRequired(url) {',
    '  return /login|signin|passport/i.test(String(url || \'\'));',
    '}',
    '',
    'export function resolveEndpoint(args = {}) {',
    "  const auto = Boolean(args.autoPublish || args['auto-publish']);",
    '  if (auto) {',
    "    throw new Error('HANDOFF_ONLY: scaffold target is review-only until live verified');",
    '  }',
    "  return 'handoff';",
    '}',
    '',
    'export async function verifyScheduleReadOnly(page, { selectors = SELECTORS, step = STEP } = {}) {',
    '  return verifySchedule(page, {',
    '    toggleSelector: selectors.scheduleToggle,',
    '    checkboxSelector: selectors.scheduleCheckbox,',
    "    modalSelector: selectors.scheduleModal || 'div.Modal-wrapper',",
    "    modalHeading: '',",
    '    cancelSelector: selectors.scheduleCancel,',
    "    cancelText: 'Cancel',",
    '    step,',
    '  });',
    '}',
    '',
    'export async function applyOptionalSettings(page, { args = {}, job = null, fieldsReport = null, step = STEP, selectors = SELECTORS } = {}) {',
    '  const out = { skipped: true, results: [] };',
    '  const scheduleRaw = args.scheduleAt !== undefined ? args.scheduleAt : job?.fields?.schedule_at;',
    "  const wantSchedule = scheduleRaw === undefined || scheduleRaw === null ? '' : String(scheduleRaw).trim();",
    '  if (!wantSchedule) {',
    "    if (fieldsReport) fieldsReport.skippedUnset('schedule_at', 'unset');",
    "    out.results.push({ field: 'schedule_at', status: 'skipped_unset' });",
    '  } else {',
    '    out.skipped = false;',
    "    let sr = { ok: false, reason: 'no_page' };",
    '    if (page) sr = await verifyScheduleReadOnly(page, { selectors, step });',
    '    if (sr && sr.ok) {',
    "      if (fieldsReport) fieldsReport.applied('schedule_at', job?.field_sources?.schedule_at || 'args', wantSchedule, 'verified_readonly', sr.pickers);",
    "      out.results.push({ field: 'schedule_at', status: 'filled' });",
    '    } else {',
    "      if (fieldsReport) fieldsReport.unverified('schedule_at', job?.field_sources?.schedule_at || 'args', wantSchedule, (sr && sr.reason) || 'schedule_unverified');",
    "      out.results.push({ field: 'schedule_at', status: 'unverified' });",
    '    }',
    '  }',
    '  const aiRaw = args.aiGenerated !== undefined ? args.aiGenerated : job?.fields?.ai_generated;',
    "  if (aiRaw === undefined || aiRaw === null || aiRaw === '') {",
    "    if (fieldsReport) fieldsReport.skippedUnset('ai_generated', 'unset');",
    "    out.results.push({ field: 'ai_generated', status: 'skipped_unset' });",
    '  } else {',
    '    out.skipped = false;',
    "    if (fieldsReport) fieldsReport.unverified('ai_generated', job?.field_sources?.ai_generated || 'args', aiRaw, 'scaffold_not_implemented');",
    "    out.results.push({ field: 'ai_generated', status: 'unverified' });",
    '  }',
    '  return out;',
    '}',
    '',
    'export async function focusEditor(page, { selector = SELECTORS.body, step = STEP } = {}) {',
    '  const loc = await page',
    '    .evaluate((sel) => {',
    '      const el = document.querySelector(sel);',
    '      if (!el) return null;',
    '      const r = el.getBoundingClientRect();',
    '      if (r.width <= 0 || r.height <= 0) return null;',
    '      return { x: r.x, y: r.y, w: r.width, h: r.height };',
    '    }, selector)',
    '    .catch(() => null);',
    "  if (!loc) return { ok: false, why: 'editor_not_found' };",
    '  return clickVerified(page, {',
    '    locate: async () => loc,',
    '    want: {},',
    '    settleMs: 120,',
    "    label: 'focus editor',",
    '    log: (_t, m) => log(step, m),',
    '  });',
    '}',
    '',
    'export async function fillScaffold(page, { args = {}, job = null, body = \'\', fieldsReport = null, step = STEP } = {}) {',
    '  const focused = await focusEditor(page, { step });',
    '  if (!focused.ok) return { ok: false, why: focused.why || \'editor_focus_failed\' };',
    "  return { ok: false, why: 'TODO_IMPLEMENT_FILL_AND_READBACK' };",
    '}',
    '',
    'if (!globalThis.__OP_NO_AUTORUN) {',
    '  runDriver(async () => {',
    '    const args = readArgs();',
    '    const job = loadDriverJob({ opArgs: args });',
    '    const endpoint = resolveEndpoint(args);',
    '    const fieldsReport = createFieldsReport(job?.field_sources, job?.required_fields, job?.provided_fields);',
    '    if (!args.source && job?.source_id) args.source = job.source_id;',
    "    if (!args.contentKey && !args['content-key'] && job?.content_key) args.contentKey = job.content_key;",
    '    if (!args.delivery && job?.delivery_id) args.delivery = job.delivery_id;',
    '    if (!args.slot && job?.slot) args.slot = job.slot;',
    '    if (!args.bodyFile) {',
    '      const bf = job?.fields?.body_file;',
    '      if (bf) args.bodyFile = path.isAbsolute(bf) ? bf : path.join(path.dirname(job.job_file), bf);',
    '    }',
    "    const source = requireArg(args, 'source', 'source id');",
    "    const contentKey = args.contentKey || args['content-key'];",
    "    if (!contentKey) throw new Error('[args] missing contentKey');",
    '    assertNotRepeated({',
    '      source,',
    '      contentKey,',
    '      platform: args.slot || STEP,',
    '      delivery: args.delivery,',
    '      allowRepeat: allowRepeatFlag(args),',
    "      stage: 'fill',",
    '    });',
    '    const pending = handoffPending(args.delivery, args.slot || STEP, source);',
    '    if (pending && !args.allowRepeat) {',
    "      throw new Error('[handoff guard] target already handed off (status=' + pending.status + '); refusing to refill');",
    '    }',
    "    const bodyFile = abs(requireArg(args, 'bodyFile', 'body file path'));",
    "    if (!fs.existsSync(bodyFile)) throw new Error('body file not found: ' + bodyFile);",
    "    const body = fs.readFileSync(bodyFile, 'utf8').trim();",
    '    materialGuard(body, { step: STEP });',
    "    const spaceName = args.space || cfg.spacePrefix() + '-' + STEP;",
    '    const task = await openSpaceAuto(spaceName, { spaceId: args.spaceId });',
    '    const page = await task.newPage();',
    "    await page.goto(EDITOR_URL, { timeout: 45000, waitUntil: 'domcontentloaded' });",
    '    const landed = await page.url();',
    "    if (loginRequired(landed)) throw new Error('LOGIN_REQUIRED: ' + landed);",
    "    log(STEP, 'Opened editor: ' + landed);",
    '    const filled = await fillScaffold(page, { args, job, body, fieldsReport, step: STEP });',
    "    if (!filled.ok) throw new Error('SCAFFOLD_TODO: ' + filled.why);",
    "    markSideEffect('draft');",
    "    fieldsReport.applied('body_file', job?.field_sources?.body_file || 'args', body.length, body.length);",
    '    await applyOptionalSettings(page, { args, job, fieldsReport, step: STEP });',
    '    const finish = createSlotFinisher({',
    '      job,',
    '      fieldsReport,',
    "      expectedFields: ['title', 'body_file', 'schedule_at', 'ai_generated'],",
    '      spaceId: task.spaceId,',
    '      spaceName: task.name || spaceName,',
    '      endpoint,',
    '      record: () => {},',
    '    });',
    "    const res = finish('ready');",
    "    log(STEP, 'Review-only scaffold: stopped before the publish button.');",
    '    return res;',
    '  }, { step: STEP });',
    '}',
    '',
  ];
  return lines.join('\n');
}

export function buildTest({ target, slot, driverRel, libRel }) {
  return [
    `// 06_tools/tests/${slot}-scaffold.test.mjs — offline scaffold test for ${target}`,
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    '',
    'globalThis.__OP_NO_AUTORUN = true;',
    `const drv = await import(${JSON.stringify(driverRel)});`,
    `const { createFieldsReport } = await import(${JSON.stringify(libRel)});`,
    'delete globalThis.__OP_NO_AUTORUN;',
    '',
    `test('${target} scaffold: review-only identity and strict skip-unset optional settings', async () => {`,
    `  assert.equal(drv.TARGET, '${target}');`,
    `  assert.equal(drv.STEP, '${slot}');`,
    '  assert.equal(drv.REVIEW_ONLY, true);',
    "  assert.equal(drv.resolveEndpoint({}), 'handoff');",
    "  assert.throws(() => drv.resolveEndpoint({ autoPublish: true }), /HANDOFF_ONLY/);",
    "  assert.equal(drv.loginRequired('https://example.invalid/login'), true);",
    "  assert.equal(drv.loginRequired('https://example.invalid/editor'), false);",
    '  const fr = createFieldsReport({}, [], []);',
    '  const r = await drv.applyOptionalSettings(null, { args: {}, fieldsReport: fr });',
    '  assert.equal(r.skipped, true);',
    "  const fin = fr.finalize(['schedule_at', 'ai_generated']);",
    "  assert.deepEqual([...fin.skipped_unset].sort(), ['ai_generated', 'schedule_at']);",
    '});',
    '',
  ].join('\n');
}

export function scaffoldTarget({
  target,
  slot = '',
  url = '',
  outDir = WORKSPACE,
  dryRun = false,
  force = false,
} = {}) {
  const ids = parseTargetId(target);
  const normalizedSlot = normalizeSlot(slot, ids.platform, ids.format);
  const normalizedUrl = normalizeUrl(url);
  const absOut = path.resolve(outDir || WORKSPACE);
  const layout = detectLayout(absOut);

  const schema = buildSchema({
    target: ids.target,
    platform: ids.platform,
    format: ids.format,
    slot: normalizedSlot,
    url: normalizedUrl,
  });
  schema.script = `${layout.schemaScriptPrefix}${normalizedSlot}.mjs`;
  const schemaPath = path.join(layout.schemaDir, `${ids.target}.json`);
  const driverPath = path.join(layout.driverDir, `${normalizedSlot}.mjs`);
  const testPath = path.join(layout.testDir, `${normalizedSlot}-scaffold.test.mjs`);

  const driverRel = path.relative(layout.testDir, driverPath).replace(/\\/g, '/');
  const libRel = path.relative(layout.testDir, layout.libEntry).replace(/\\/g, '/');
  const driverContent = buildDriver({ target: ids.target, slot: normalizedSlot, url: normalizedUrl });
  const testContent = buildTest({
    target: ids.target,
    slot: normalizedSlot,
    driverRel: driverRel.startsWith('.') ? driverRel : `./${driverRel}`,
    libRel: libRel.startsWith('.') ? libRel : `./${libRel}`,
  });
  const schemaContent = JSON.stringify(schema, null, 2) + '\n';

  const plan = [
    { abs: schemaPath, content: schemaContent },
    { abs: driverPath, content: driverContent },
    { abs: testPath, content: testContent },
  ];
  const existing = plan.filter((item) => fs.existsSync(item.abs));
  if (existing.length && !force) {
    const files = existing.map((item) => path.relative(absOut, item.abs).replace(/\\/g, '/'));
    return {
      ok: false,
      error: 'EEXIST',
      message: `refusing to overwrite existing scaffold files without --force: ${files.join(', ')}`,
      target: ids.target,
      slot: normalizedSlot,
      outDir: absOut,
      dryRun,
      files,
      written: [],
    };
  }

  const files = plan.map((item) => ({
    path: path.relative(absOut, item.abs).replace(/\\/g, '/'),
    action: dryRun ? 'dry-run' : fs.existsSync(item.abs) ? 'overwrite' : 'create',
  }));
  if (!dryRun) {
    for (const item of plan) {
      fs.mkdirSync(path.dirname(item.abs), { recursive: true });
      fs.writeFileSync(item.abs, item.content, 'utf8');
    }
  }
  return {
    ok: true,
    target: ids.target,
    platform: ids.platform,
    format: ids.format,
    slot: normalizedSlot,
    url: normalizedUrl,
    layout: layout.name,
    outDir: absOut,
    dryRun,
    force: Boolean(force),
    files,
    written: dryRun ? [] : files.map((f) => f.path),
  };
}

function parseArgv(argv) {
  const out = { _: [], flags: {} };
  const valueFlags = new Set(['slot', 'url', 'out-dir']);
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const key = (eq >= 0 ? a.slice(2, eq) : a.slice(2)).trim();
    if (valueFlags.has(key)) {
      const val = eq >= 0 ? a.slice(eq + 1) : argv[++i];
      if (val === undefined) throw new Error(`missing value for --${key}`);
      out.flags[key] = String(val);
    } else if (key === 'dry-run' || key === 'force' || key === 'json' || key === 'help' || key === 'h') {
      out.flags[key] = true;
    } else {
      throw new Error(`unknown option --${key}`);
    }
  }
  return out;
}

const HELP = [
  'Usage: node 06_tools/scaffold-target.mjs <platform>.<format> [options]',
  '',
  'Options:',
  '  --slot <slot>       driver slot/file name (default: <platform>-<format>)',
  '  --url <upload_url>  editor URL (default: https://example.invalid/)',
  '  --out-dir <dir>     output root (default: workspace root)',
  '  --dry-run           print planned files without writing',
  '  --force             overwrite existing files',
  '  --json              print machine-readable JSON result',
  '  --help              show this help',
  '',
].join('\n');

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isMain) {
  let parsed;
  try {
    parsed = parseArgv(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    console.error(HELP);
    process.exit(2);
  }
  if (parsed.flags.help || parsed.flags.h) {
    process.stdout.write(HELP);
    process.exit(0);
  }
  const target = parsed._[0];
  if (!target) {
    console.error('missing target id <platform>.<format>');
    console.error(HELP);
    process.exit(2);
  }
  let res;
  try {
    res = scaffoldTarget({
      target,
      slot: parsed.flags.slot || '',
      url: parsed.flags.url || '',
      outDir: parsed.flags['out-dir'] || WORKSPACE,
      dryRun: Boolean(parsed.flags['dry-run']),
      force: Boolean(parsed.flags.force),
    });
  } catch (e) {
    if (parsed.flags.json) {
      process.stdout.write(JSON.stringify({ ok: false, error: 'EINVAL', message: e.message }, null, 2) + '\n');
    } else {
      console.error(e.message);
    }
    process.exit(2);
  }
  if (parsed.flags.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else if (res.ok) {
    const verb = res.dryRun ? 'planned' : 'wrote';
    console.log(`scaffold ${res.target} (slot=${res.slot}, layout=${res.layout}) ${verb}:`);
    for (const f of res.files) console.log(`  ${f.action.padEnd(9)} ${f.path}`);
  } else {
    console.error(res.message || 'scaffold failed');
  }
  process.exit(res.ok ? 0 : 1);
}
