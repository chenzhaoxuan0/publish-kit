// 06_tools/tests/pk235-receipts-isolation.test.mjs — publish-kit v2.3.5 B offline regressions
//
// Zero network, zero browser, zero real publish side effects. Covers:
//   1. Stateless business config isolation vs legacy mode (r1 F2)
//   2. Field receipt readback truthfulness: missing_readback, empty_readback, readback_conflict,
//      readback_empty, omitted vs explicit false, and cleanForAuto no-false-positive guards (r1 F4 / r3 §5)
//   3. douyin-topics selectTopics real chipTexts/landed readback vs partial/notInLib skips
//   4. form-controls closeSyncPublishSwitch radio-pair fix (no false-bounce on 不同时发布) & bounce detect
//   5. shipinhao setOriginalDeclare mock shadow DOM: missing (unverified), bounce (failed), confirmed (applied)
//   6. Explicit non-click schedule block (declined=schedule, publishClicked=false, status=ready)
//      vs post-click unknown (sent_unconfirmed, publishClicked=true, non-retryable) in commitPublish & publishAll

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

// Isolate config.mjs before its import-time .env lookup, including the reload
// after the config test and any ledger writes by the injected runner.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pk235-receipts-'));
const env = {
  PUBLISH_KIT_HOME: home,
  PUBLISH_KIT_CONFIG: path.join(home, 'config.yaml'),
  OP_CONFIG_PATH: path.join(home, 'config.yaml'),
  OP_CONFIG_FALLBACK: '1',
  OP_LEDGER_AUTO_COMMIT: '0',
  OP_SCREENSHOT_DIR: '',
  OP_STATELESS: '0',
};
const previous = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
const previousAutorun = globalThis.__OP_NO_AUTORUN;
globalThis.__OP_NO_AUTORUN = true;
Object.assign(process.env, env);
fs.writeFileSync(env.OP_CONFIG_PATH, '{}\n');
after(() => {
  globalThis.__OP_NO_AUTORUN = previousAutorun;
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILL_DIR = ROOT;

const cfg = await import('../../lib/config.mjs');
const { createFieldsReport, buildSlotResult } = await import('../../lib/driver-contract.mjs');
const { assess } = await import('../../lib/slot-report.mjs');
const { selectTopics, resolveVideoTopics, recordTopicReadback } = await import('../../lib/douyin-topics.mjs');
const { closeSyncPublishSwitch } = await import('../../lib/form-controls.mjs');
const { commitPublish } = await import('../../lib/publish-commit.mjs');
const { setOriginalDeclare, resolveShipinhaoLocation } = await import('../../platforms/shipinhao.mjs');
const { classifySlotOutcome, isSentUnconfirmedResult, parseSlotOutput, publishAll } = await import('../publish-all.mjs');
const { scanText } = await import('../lib/secret-scanner.mjs');

async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk235-test-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function evalWithDom(doc, win = { innerWidth: 1600, innerHeight: 900 }, loc = { href: 'https://example.invalid/' }) {
  return async (fn, arg) => {
    const f = new Function(
      'document',
      'window',
      'location',
      'getComputedStyle',
      'Event',
      `return (${fn.toString()})`
    )(
      doc,
      win,
      loc,
      () => ({ visibility: 'visible', display: 'block' }),
      class FakeEvent {
        constructor(type, init = {}) {
          this.type = type;
          this.bubbles = Boolean(init.bubbles);
        }
      }
    );
    return await f(arg);
  };
}

function writeTestConfig(dir) {
  const p = path.join(dir, 'config.yaml');
  fs.writeFileSync(
    p,
    YAML.stringify({
      runtime: { space_prefix: 'pfx-test' },
      content: { domain: '本地科技频道', language: 'zh-CN' },
      publish: {
        screenshot_dir: 'shots-custom',
        declare_ai: true,
      },
      platforms: {
        wechat: {
          enabled: true,
          app_id: 'EXAMPLE_WX_APP_ID',
          app_secret: 'EXAMPLE_APP_SECRET',
          max_images: 18,
        },
        youtube: {
          enabled: true,
          client_id: 'EXAMPLE_YT_CID',
          refresh_token: 'EXAMPLE_YT_RT',
        },
        x: { enabled: true, api_key: 'EXAMPLE_X_KEY' },
        lark: { user_open_id: 'ou_example_user' },
        douyin: {
          enabled: true,
          album: '本机测试合集',
          self_declare: true,
          music: '本机测试音乐',
        },
        shipinhao: {
          album: '视频号本机合集',
          hide_location: true,
        },
      },
    }),
    'utf8'
  );
  return p;
}

test('pk235: stateless isolates business config while preserving runtime, credentials, and legacy mode', async () => {
  await withTempDir(async (tmp) => {
    const configPath = writeTestConfig(tmp);
    const prevOpCfg = process.env.OP_CONFIG_PATH;
    const prevPkCfg = process.env.PUBLISH_KIT_CONFIG;
    const prevStateless = process.env.OP_STATELESS;
    const prevArgs = globalThis.__OP_ARGS__;
    try {
      process.env.OP_CONFIG_PATH = configPath;
      process.env.PUBLISH_KIT_CONFIG = configPath;
      delete globalThis.__OP_ARGS__;
      // Positive control before isolation: the platform keys must actually load.
      process.env.OP_STATELESS = '0';
      cfg.reload();
      assert.equal(cfg.enabled('douyin'), true);
      assert.equal(cfg.hint('douyin', 'album'), '本机测试合集');
      assert.equal(cfg.bool('douyin', 'self_declare'), true);
      assert.equal(cfg.hint('shipinhao', 'album'), '视频号本机合集');
      assert.equal(cfg.bool('shipinhao', 'hide_location'), true);
      const location = (fields) => resolveShipinhaoLocation({}, { fields }, cfg.isStateless());
      assert.deepEqual(location({}), { explicitHideLoc: undefined, hideLoc: true });
      assert.deepEqual(location({ hide_location: false }), { explicitHideLoc: false, hideLoc: false });

      process.env.OP_STATELESS = '1';
      cfg.reload();

      assert.equal(cfg.isStateless(), true);
      // Business config fields must be isolated in stateless mode
      assert.equal(cfg.hint('douyin', 'album'), '');
      assert.equal(cfg.hint('douyin', 'music'), '');
      assert.equal(cfg.bool('douyin', 'self_declare'), false);
      assert.equal(cfg.hint('shipinhao', 'album'), '');
      assert.equal(cfg.bool('shipinhao', 'hide_location'), false);
      assert.equal(cfg.domain(), '');
      assert.equal(cfg.declareAi(), false);
      assert.equal(cfg.legacyFallbackEnabled(), false);
      assert.deepEqual(location({}), { explicitHideLoc: undefined, hideLoc: false });
      assert.deepEqual(location({ hide_location: false }), { explicitHideLoc: false, hideLoc: false });
      assert.deepEqual(location({ hide_location: true }), { explicitHideLoc: true, hideLoc: true });

      // Runtime & credentials must remain readable in stateless mode
      assert.equal(cfg.enabled('douyin'), true);
      assert.equal(cfg.spacePrefix(), 'pfx-test');
      assert.equal(cfg.language(), 'zh-CN');
      assert.match(cfg.screenshotDir().replace(/\\/g, '/'), /shots-custom$/);
      assert.equal(cfg.bool('wechat', 'enabled'), true);
      assert.equal(cfg.hint('wechat', 'app_id'), 'EXAMPLE_WX_APP_ID');
      assert.equal(cfg.hint('wechat', 'app_secret'), 'EXAMPLE_APP_SECRET');
      assert.equal(cfg.hint('wechat', 'max_images'), '18');
      assert.equal(cfg.hint('youtube', 'client_id'), 'EXAMPLE_YT_CID');
      assert.equal(cfg.hint('youtube', 'refresh_token'), 'EXAMPLE_YT_RT');
      assert.equal(cfg.hint('x', 'api_key'), 'EXAMPLE_X_KEY');
      assert.equal(cfg.hint('lark', 'user_open_id'), 'ou_example_user');

      // Explicit __OP_ARGS__.stateless = true takes precedence too
      process.env.OP_STATELESS = '0';
      globalThis.__OP_ARGS__ = { stateless: true, configPath };
      cfg.reload();
      assert.equal(cfg.hint('shipinhao', 'album'), '');
      assert.equal(cfg.bool('shipinhao', 'hide_location'), false);

      // Legacy mode preserves business config behavior
      globalThis.__OP_ARGS__ = { stateless: false, configPath };
      cfg.reload();
      assert.equal(cfg.isStateless(), false);
      assert.equal(cfg.hint('douyin', 'album'), '本机测试合集');
      assert.equal(cfg.hint('douyin', 'music'), '本机测试音乐');
      assert.equal(cfg.bool('douyin', 'self_declare'), true);
      assert.equal(cfg.hint('shipinhao', 'album'), '视频号本机合集');
      assert.equal(cfg.bool('shipinhao', 'hide_location'), true);
      assert.equal(cfg.domain(), '本地科技频道');
      assert.equal(cfg.declareAi(), true);
      assert.equal(cfg.legacyFallbackEnabled(), true);
    } finally {
      if (prevOpCfg === undefined) delete process.env.OP_CONFIG_PATH; else process.env.OP_CONFIG_PATH = prevOpCfg;
      if (prevPkCfg === undefined) delete process.env.PUBLISH_KIT_CONFIG; else process.env.PUBLISH_KIT_CONFIG = prevPkCfg;
      if (prevStateless === undefined) delete process.env.OP_STATELESS; else process.env.OP_STATELESS = prevStateless;
      globalThis.__OP_ARGS__ = prevArgs;
      try { cfg.reload(); } catch { /* ignore when default config absent */ }
    }
  });
});

test('pk235: fieldsReport & assess reject missing readback, empty readback, and boolean/array conflicts', () => {
  const sources = {
    title: { source: 'target', value: '标题' },
    tags: { source: 'target', value: ['AI', '大模型'] },
    same_publish: { source: 'target', value: false },
    ai_generated: { source: 'target', value: false },
    hide_location: { source: 'unset', value: undefined },
  };

  // 1. Missing/null/empty readback cannot become applied
  const frMissing = createFieldsReport(sources, ['title'], ['title', 'tags', 'ai_generated']);
  frMissing.applied('title', sources.title, '标题', '');
  frMissing.applied('tags', sources.tags, ['AI', '大模型'], undefined);
  frMissing.applied('ai_generated', sources.ai_generated, false, false);
  frMissing.skippedUnset('hide_location', sources.hide_location);
  const finMissing = frMissing.finalize(['title', 'tags', 'ai_generated', 'hide_location']);

  assert.deepEqual(finMissing.applied.map((x) => [x.field, x.expected, x.actual]), [
    ['ai_generated', false, false],
  ]);
  assert.deepEqual(
    finMissing.unverified.map((x) => [x.field, x.reason]),
    [
      ['title', 'empty_readback'],
      ['tags', 'missing_readback'],
    ]
  );
  assert.deepEqual(finMissing.skipped_unset.map((x) => x.field), ['hide_location']);
  const repMissing = assess({ fieldsReport: finMissing, requiredFields: ['title'] });
  assert.equal(repMissing.cleanForAuto, false);
  assert.equal(repMissing.risks.some((r) => r.rule === 'config_default_used'), false);

  // 2. Boolean conflict (same_publish=false readback true) & empty array conflict (tags=['AI'] readback [])
  const frConflict = createFieldsReport(sources, [], ['same_publish', 'tags']);
  frConflict.applied('same_publish', sources.same_publish, false, true);
  frConflict.applied('tags', sources.tags, ['AI', '大模型'], []);
  const finConflict = frConflict.finalize(['same_publish', 'tags']);
  assert.equal(finConflict.applied.length, 0);
  assert.deepEqual(
    finConflict.failed.map((x) => [x.field, x.reason]),
    [
      ['same_publish', 'readback_conflict'],
      ['tags', 'readback_empty'],
    ]
  );
  assert.equal(assess({ fieldsReport: finConflict }).cleanForAuto, false);

  // 3. Omitted provided field in finalize() turns into unverified(missing_readback)
  const frOmitted = createFieldsReport(sources, [], ['tags', 'ai_generated']);
  frOmitted.applied('ai_generated', sources.ai_generated, false, false);
  const finOmitted = frOmitted.finalize(['ai_generated']);
  assert.deepEqual(finOmitted.unverified.map((x) => [x.field, x.reason]), [['tags', 'missing_readback']]);
  assert.equal(assess({ fieldsReport: finOmitted }).cleanForAuto, false);

  // 4. assess() raw input defense-in-depth (bypassing createFieldsReport)
  const repRawConflict = assess({
    fieldsReport: {
      applied: [{ field: 'original', source: 'target', expected: true, actual: false }],
      skipped_unset: [],
      failed: [],
      unverified: [],
    },
  });
  assert.equal(repRawConflict.cleanForAuto, false);
  assert.equal(repRawConflict.failed[0].reason, 'readback_conflict');

  const repRawMissing = assess({
    fieldsReport: {
      applied: [{ field: 'tags', source: 'target', expected: ['AI'] }],
      skipped_unset: [],
      failed: [],
      unverified: [],
    },
  });
  assert.equal(repRawMissing.cleanForAuto, false);
  assert.equal(repRawMissing.unverified[0].reason, 'missing_readback');
});

test('pk235: buildSlotResult blocks cleanForAuto on empty job evidence, sent_unconfirmed, and declined', () => {
  const job = {
    run_id: 'r-1',
    job_id: 'j-1',
    attempt: 1,
    input_digest: 'sha256:abc',
    target: 'douyin.video',
    slot: 'douyin',
    allowed_endpoint: 'auto_publish',
    receipt_file: path.join(os.tmpdir(), 'pk235-noop-receipt.json'),
    required_fields: ['title'],
    provided_fields: ['title', 'tags'],
  };
  const emptyFr = createFieldsReport({}, ['title'], ['title', 'tags']).finalize();
  // simulate a forged empty fieldsReport bypassing finalize's provided iteration
  const blankFr = { applied: [], skipped_unset: [], failed: [], unverified: [] };
  const resNoEvidence = buildSlotResult({ job, status: 'ready', ok: true, fieldsReport: blankFr });
  assert.equal(resNoEvidence.report.cleanForAuto, false);
  assert.ok(resNoEvidence.report.risks.some((r) => r.rule === 'no_field_evidence'));
  const stale = { cleanForAuto: true, reasons: [], risks: [] };
  const partial = buildSlotResult({
    job, status: 'ready', ok: true, fieldsReport: { applied: [] }, extra: { report: stale },
  });
  assert.equal(partial.report.cleanForAuto, false);
  assert.ok(partial.report.risks.some((r) => r.rule === 'no_field_evidence'));
  assert.equal(stale.cleanForAuto, true);
  assert.equal(assess({ fieldsReport: emptyFr, requiredFields: ['title'] }).cleanForAuto, false);

  const resUnconfirmed = buildSlotResult({
    status: 'sent_unconfirmed',
    ok: false,
    report: { cleanForAuto: true, reasons: [], risks: [] },
  });
  assert.equal(resUnconfirmed.report.cleanForAuto, false);
  assert.ok(resUnconfirmed.report.risks.some((r) => r.rule === 'slot_not_clean'));

  const resDeclined = buildSlotResult({
    status: 'ready',
    ok: false,
    extra: { declined: 'schedule', blockedReason: 'schedule_failed' },
  });
  assert.equal(resDeclined.report.cleanForAuto, false);
});

test('pk235: video tags respect explicit input, job lists, [] and body fallback', () => {
  const job = { fields: { tags: [' #AI ', '大模型'] }, field_sources: { tags: 'target' } };
  const body = '正文 #默认';
  assert.deepEqual(resolveVideoTopics({}, null, '正文'), { topicTags: [], source: 'unset' });
  assert.deepEqual(resolveVideoTopics({}, { fields: {} }, body), { topicTags: ['默认'], source: 'body' });
  assert.deepEqual(resolveVideoTopics({}, job, body), { topicTags: ['AI', '大模型'], source: 'target' });
  assert.deepEqual(resolveVideoTopics({}, { fields: { tags: [] } }, body), { topicTags: [], source: 'job' });
  assert.deepEqual(resolveVideoTopics({ tags: [] }, job, body), { topicTags: [], source: 'args' });
  assert.deepEqual(resolveVideoTopics({ tags: ['#优先'] }, job, body), { topicTags: ['优先'], source: 'args' });
  assert.deepEqual(resolveVideoTopics({ tags: '优先，#第二' }, job, body), { topicTags: ['优先', '第二'], source: 'args' });
  assert.deepEqual(job.fields.tags, [' #AI ', '大模型']);
});

test('pk235: tags need actual chip text, not an echoed keyword or count', () => {
  function readback(tags, result) {
    const fields = tags === undefined ? {} : { tags };
    const { source, topicTags } = resolveVideoTopics({}, { fields }, '正文');
    const report = createFieldsReport({}, [], Object.keys(fields));
    recordTopicReadback(report, source, topicTags, result);
    return report.finalize(['tags']);
  }
  const none = { chips: 0, chipTexts: [] };
  assert.deepEqual(readback(undefined, none).skipped_unset.map((x) => x.field), ['tags']);
  assert.deepEqual(readback([], none).applied.map((x) => [x.expected, x.actual]), [[[], []]]);
  const confirmed = readback(['AI'], { chips: 1, chipTexts: ['ai'] });
  assert.deepEqual(confirmed.applied.map((x) => [x.expected, x.actual]), [[['AI'], ['ai']]]);
  const missing = readback(['AI'], { chips: 1, landed: ['AI'] });
  assert.equal(missing.applied.length, 0);
  assert.equal(missing.unverified[0].reason, 'missing_readback');
  assert.equal(assess({ fieldsReport: missing }).cleanForAuto, false);
  const wrong = readback(['AI'], { chips: 1, chipTexts: ['旧话题'] });
  assert.deepEqual(wrong.failed[0].actual, ['旧话题']);
  assert.equal(assess({ fieldsReport: wrong }).cleanForAuto, false);
});

test('pk235: selectTopics returns real landed + chipTexts readback and does not mark unlanded tags', async () => {
  let editorText = '这是正文内容';
  const chips = [];
  let activeQuery = '';

  const buildCandidateNodes = () => {
    if (!activeQuery) return [];
    if (activeQuery === 'AI大模型') {
      return [
        {
          rowRect: { x: 120, y: 260, width: 140, height: 28 },
          name: 'AI大模型',
          countText: '1.2亿',
        },
      ];
    }
    if (activeQuery === '不存在冷门词') {
      return [
        {
          rowRect: { x: 120, y: 260, width: 140, height: 28 },
          name: '不存在冷门词',
          countText: '0',
        },
      ];
    }
    return [];
  };

  const doc = {
    querySelector: (sel) => {
      if (sel.includes('.ql-editor')) {
        return { innerText: editorText, textContent: editorText };
      }
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel === '[data-mention]') {
        return chips.map((c) => ({ innerText: `#${c}`, textContent: `#${c}` }));
      }
      if (sel.includes('tag-hash-view-name')) {
        return buildCandidateNodes().map((cand) => {
          const countEl = { textContent: cand.countText };
          const rowEl = {
            getBoundingClientRect: () => cand.rowRect,
            querySelector: (q) => (q.includes('tag-hash-view-count') ? countEl : null),
          };
          return {
            textContent: cand.name,
            parentElement: rowEl,
          };
        });
      }
      return [];
    },
  };

  const page = {
    evaluate: evalWithDom(doc),
    keyboard: {
      press: async (key) => {
        if (key === 'Escape') {
          activeQuery = '';
        } else if (key === 'Backspace') {
          editorText = editorText.slice(0, -1);
          const m = editorText.match(/#([^\s#]+)$/);
          activeQuery = m ? m[1] : '';
        }
      },
      type: async (typed) => {
        editorText += typed;
        const m = editorText.match(/#([^\s#]+)$/);
        activeQuery = m ? m[1] : '';
      },
    },
    mouse: {
      click: async (_x, _y) => {
        if (activeQuery === 'AI大模型') {
          chips.push('AI大模型');
          editorText = editorText.replace(/#AI大模型$/, ` #AI大模型 `);
          activeQuery = '';
        }
      },
    },
  };

  const res = await selectTopics(page, ['AI大模型', '不存在冷门词'], { step: 'test-topics' });
  assert.equal(res.linked, 1);
  assert.deepEqual(res.landed, ['AI大模型']);
  assert.deepEqual(res.chipTexts, ['AI大模型']);
  assert.deepEqual(res.notInLib, ['不存在冷门词']);
  assert.deepEqual(res.skipped, ['不存在冷门词']);
  assert.equal(res.garbled, false);
  const fields = createFieldsReport({}, [], ['tags']);
  recordTopicReadback(fields, 'target', ['AI大模型', '不存在冷门词'], res);
  const report = fields.finalize(['tags']);
  assert.deepEqual(report.failed[0].actual, ['AI大模型']);
  assert.equal(assess({ fieldsReport: report }).cleanForAuto, false);
});

test('pk235: closeSyncPublishSwitch ignores checked 不同时发布 inside wrapper and flags real bounce', async () => {
  // Case 1: Wrapper div starts with "同时发布到" and holds radio "不同时发布" (checked) + "同时发布到" (unchecked)
  const makeLeaf = (text, rect) => ({
    childElementCount: 0,
    textContent: text,
    getBoundingClientRect: () => rect,
    parentElement: null,
  });
  const makeRadioDom = ({ offChecked, onChecked, stickyBounce = false }) => {
    const offRect = { x: 100, y: 120, width: 70, height: 22 };
    const onRect = { x: 190, y: 120, width: 70, height: 22 };
    const state = { offChecked, onChecked };
    const offInp = {
      tagName: 'INPUT',
      get checked() {
        return state.offChecked;
      },
      click() {
        if (!stickyBounce) {
          state.offChecked = true;
          state.onChecked = false;
        }
      },
      dispatchEvent() {},
    };
    const onInp = {
      tagName: 'INPUT',
      get checked() {
        return state.onChecked;
      },
      click() {},
      dispatchEvent() {},
    };
    const offLeaf = makeLeaf('不同时发布', offRect);
    const onLeaf = makeLeaf('同时发布到', onRect);
    const offRow = {
      className: '',
      childElementCount: 2,
      getBoundingClientRect: () => offRect,
      querySelector: (s) => (s.includes('radio') ? offInp : null),
      parentElement: null,
    };
    const onRow = {
      className: '',
      childElementCount: 2,
      getBoundingClientRect: () => onRect,
      querySelector: (s) => (s.includes('radio') ? onInp : null),
      parentElement: null,
    };
    offLeaf.parentElement = offRow;
    onLeaf.parentElement = onRow;
    const outerWrapper = {
      textContent: '同时发布到 不同时发布 同时发布到',
      className: 'sync-wrapper',
      getBoundingClientRect: () => ({ x: 90, y: 110, width: 240, height: 40 }),
      getAttribute: () => null,
      matches: () => false,
      querySelector: (s) => (s.includes('checkbox') ? offInp : null),
    };
    const allNodes = [outerWrapper, offRow, offLeaf, onRow, onLeaf];
    const doc = {
      body: outerWrapper,
      querySelectorAll: (sel) => {
        if (sel === '*') return allNodes;
        return [outerWrapper];
      },
    };
    return {
      state,
      page: {
        evaluate: evalWithDom(doc),
        mouse: {
          clicks: 0,
          async click() {
            this.clicks++;
            if (!stickyBounce) {
              state.offChecked = true;
              state.onChecked = false;
            }
          },
        },
      },
    };
  };

  const offCase = makeRadioDom({ offChecked: true, onChecked: false });
  const offRes = await closeSyncPublishSwitch(offCase.page, { delay: () => {} });
  assert.equal(offRes.found, true);
  assert.equal(offRes.wasChecked, false);
  assert.equal(offRes.bounced, false);
  assert.equal(offRes.clicked, 0);
  assert.equal(offCase.page.mouse.clicks, 0);

  const bounceCase = makeRadioDom({ offChecked: false, onChecked: true, stickyBounce: true });
  const bounceRes = await closeSyncPublishSwitch(bounceCase.page, { delay: () => {} });
  assert.equal(bounceRes.found, true);
  assert.equal(bounceRes.wasChecked, true);
  assert.equal(bounceRes.bounced, true);
  assert.equal(bounceRes.domClicked, true);
  assert.ok(bounceRes.clicked >= 1);
});

test('pk235: shipinhao setOriginalDeclare handles missing control, bounce, and confirmed dialog readback', async () => {
  function makeWujiePage({ present = true, bounce = false } = {}) {
    const state = { originalChecked: false, modalOpen: false, agreeChecked: false };
    const lblRect = { x: 100, y: 200, width: 120, height: 28 };
    const dlgRect = { x: 200, y: 260, width: 420, height: 200 };
    const btnRect = { x: 350, y: 400, width: 90, height: 32 };

    const origInput = {
      tagName: 'INPUT',
      type: 'checkbox',
      textContent: '',
      getBoundingClientRect: () => ({ x: 100, y: 200, width: 14, height: 14 }),
      get checked() {
        return state.originalChecked;
      },
    };
    const origLabel = {
      tagName: 'LABEL',
      className: 'ant-checkbox-wrapper',
      textContent: '声明原创',
      parentElement: null,
      scrollIntoView() {},
      getBoundingClientRect: () => lblRect,
      getAttribute: () => null,
      closest: () => null,
    };
    const origHost = {
      tagName: 'DIV',
      className: 'declare-original-checkbox',
      innerHTML: '',
      textContent: '声明原创',
      getBoundingClientRect: () => lblRect,
      querySelector: (s) => {
        if (s === 'input[type="checkbox"]') return origInput;
        if (s === 'label.ant-checkbox-wrapper') return origLabel;
        return null;
      },
    };
    origLabel.parentElement = origHost;

    const agreeInput = {
      tagName: 'INPUT',
      className: 'ant-checkbox-input',
      textContent: '',
      getBoundingClientRect: () => ({ x: 220, y: 310, width: 14, height: 14 }),
      get checked() {
        return state.agreeChecked;
      },
      click() {
        state.agreeChecked = true;
      },
      closest: () => null,
    };
    const confirmBtn = {
      tagName: 'BUTTON',
      className: 'weui-desktop-btn weui-desktop-btn_primary',
      textContent: '声明原创',
      disabled: false,
      scrollIntoView() {},
      getBoundingClientRect: () => btnRect,
      click() {
        state.modalOpen = false;
        if (!bounce) state.originalChecked = true;
      },
    };
    const fullDialog = {
      tagName: 'DIV',
      className: 'weui-desktop-dialog',
      textContent: '原创声明须知 我已阅读并同意',
      getBoundingClientRect: () => (state.modalOpen ? dlgRect : { x: 0, y: 0, width: 0, height: 0 }),
      closest: (s) => (s === '.weui-desktop-dialog' ? fullDialog : null),
      querySelector: (s) => (s.includes('checkbox') ? agreeInput : null),
      querySelectorAll: () => [confirmBtn],
    };
    const dlgBody = {
      tagName: 'DIV',
      className: 'weui-desktop-dialog__bd',
      textContent: '原创声明须知 我已阅读并同意《原创声明须知》',
      parentElement: fullDialog,
      getBoundingClientRect: () => (state.modalOpen ? { x: 210, y: 270, width: 400, height: 150 } : { x: 0, y: 0, width: 0, height: 0 }),
      closest: (s) => (s === '.weui-desktop-dialog' ? fullDialog : null),
    };

    const shadowRoot = {
      querySelectorAll: () => {
        if (!present) return [];
        const base = [origHost, origLabel, origInput];
        return state.modalOpen ? [...base, fullDialog, dlgBody, agreeInput, confirmBtn] : base;
      },
      elementFromPoint: (px, py) => {
        if (!present) return null;
        if (px >= lblRect.x && px <= lblRect.x + lblRect.width && py >= lblRect.y && py <= lblRect.y + lblRect.height) {
          return origLabel;
        }
        return null;
      },
    };
    const wujieApp = {
      tagName: 'WUJIE-APP',
      shadowRoot,
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    };
    const doc = {
      querySelectorAll: (sel) => (sel === '*' ? [wujieApp] : []),
      elementFromPoint: () => wujieApp,
    };

    return {
      state,
      evaluate: evalWithDom(doc),
      mouse: {
        async click(px, py) {
          if (px >= lblRect.x && px <= lblRect.x + lblRect.width && py >= lblRect.y && py <= lblRect.y + lblRect.height) {
            state.modalOpen = true;
          } else if (px >= btnRect.x && px <= btnRect.x + btnRect.width && py >= btnRect.y && py <= btnRect.y + btnRect.height) {
            confirmBtn.click();
          }
        },
      },
    };
  }

  const missingRes = await setOriginalDeclare(makeWujiePage({ present: false }));
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.checked, null);
  assert.equal(missingRes.status, 'unverified');

  const bounceRes = await setOriginalDeclare(makeWujiePage({ present: true, bounce: true }));
  assert.equal(bounceRes.ok, false);
  assert.equal(bounceRes.checked, false);
  assert.equal(bounceRes.status, 'failed');

  const okRes = await setOriginalDeclare(makeWujiePage({ present: true, bounce: false }));
  assert.equal(okRes.ok, true);
  assert.equal(okRes.checked, true);
  assert.equal(okRes.status, 'applied');
});

test('pk235: explicit non-click scheduleFailed vs clicked-then-unknown sent_unconfirmed across commitPublish & publishAll', async () => {
  const makeCommitPage = ({ throwOnClick = false } = {}) => {
    const btnRect = { x: 300, y: 600, width: 96, height: 36 };
    const btn = {
      tagName: 'BUTTON',
      textContent: '发布',
      disabled: false,
      scrollIntoView() {},
      getBoundingClientRect: () => btnRect,
      closest: (s) => (s.includes('button') ? btn : null),
    };
    const editorEl = {
      value: '这是保持未清空的正文内容用于触发未确认状态',
      innerText: '这是保持未清空的正文内容用于触发未确认状态',
    };
    const doc = {
      body: { innerText: '发布页表单区', childNodes: [] },
      querySelector: () => null,
      querySelectorAll: (sel) => {
        if (sel.includes('button')) return [btn];
        if (sel === 'textarea') return [editorEl];
        return [];
      },
      elementFromPoint: (px, py) =>
        px >= btnRect.x && px <= btnRect.x + btnRect.width && py >= btnRect.y && py <= btnRect.y + btnRect.height
          ? btn
          : null,
    };
    const sideEffects = [];
    const clicks = [];
    return {
      sideEffects,
      clicks,
      page: {
        evaluate: evalWithDom(doc, { innerWidth: 1600, innerHeight: 900 }, {
          href: 'https://creator.douyin.com/creator-micro/content/upload',
        }),
        mouse: {
          click: async (x, y) => {
            clicks.push({ x, y });
            if (throwOnClick) throw new Error('Target closed mid-click');
          },
        },
      },
    };
  };

  // 1. scheduleFailed in commitPublish -> 0 clicks, publishClicked=false, status=ready, declined=schedule
  const schedMock = makeCommitPage();
  let handedOff = 0;
  const schedRes = await commitPublish(schedMock.page, {
    platform: 'douyin',
    mode: 'auto',
    scheduleAt: '2026-12-30T10:00:00+08:00',
    scheduleFailed: true,
    task: { handOff: async () => { handedOff++; } },
    markSideEffect: (s) => schedMock.sideEffects.push(s),
    log: () => {},
    warn: () => {},
  });
  assert.equal(schedMock.clicks.length, 0);
  assert.equal(schedMock.sideEffects.length, 0);
  assert.equal(handedOff, 1);
  assert.equal(schedRes.status, 'ready');
  assert.equal(schedRes.published, false);
  assert.equal(schedRes.publishClicked, false);
  assert.equal(schedRes.declined, 'schedule');
  assert.equal(classifySlotOutcome({ resJson: schedRes }), 'ready');
  assert.equal(isSentUnconfirmedResult({ resJson: schedRes }), false);

  // 2. Post-click unconfirmed poll -> 1 click, sideEffect=publish_clicked, sent_unconfirmed, publishClicked=true
  const unconfMock = makeCommitPage();
  const unconfRes = await commitPublish(unconfMock.page, {
    platform: 'douyin',
    mode: 'auto',
    pollRounds: 1,
    pollGap: [1, 2],
    bodyText: '这是一段不会命中已存在检查的正文内容',
    markSideEffect: (s) => unconfMock.sideEffects.push(s),
    log: () => {},
    warn: () => {},
  });
  assert.equal(unconfMock.clicks.length, 1);
  assert.deepEqual(unconfMock.sideEffects, ['publish_clicked']);
  assert.equal(unconfRes.status, 'sent_unconfirmed');
  assert.equal(unconfRes.sentUnconfirmed, true);
  assert.equal(unconfRes.publishClicked, true);
  assert.equal(classifySlotOutcome({ resJson: unconfRes }), 'sent_unconfirmed');
  assert.equal(isSentUnconfirmedResult({ resJson: unconfRes }), true);

  // 3. Post-click crash/error -> 1 click, sent_unconfirmed, publishClicked=true
  const crashMock = makeCommitPage({ throwOnClick: true });
  const crashRes = await commitPublish(crashMock.page, {
    platform: 'douyin',
    mode: 'auto',
    pollRounds: 1,
    pollGap: [1, 2],
    bodyText: '另一段不会命中已存在检查的正文内容',
    markSideEffect: (s) => crashMock.sideEffects.push(s),
    log: () => {},
    warn: () => {},
  });
  assert.equal(crashMock.clicks.length, 1);
  assert.deepEqual(crashMock.sideEffects, ['publish_clicked']);
  assert.equal(crashRes.status, 'sent_unconfirmed');
  assert.equal(crashRes.sentUnconfirmed, true);
  assert.equal(crashRes.publishClicked, true);

  // 4. dup.hit (published=true, publishClicked=false) remains 'published' and NOT 'ready'
  assert.equal(
    classifySlotOutcome({ resJson: { ok: true, status: 'published', published: true, publishClicked: false } }),
    'published'
  );
  // Legacy ambiguous scheduleFailed without declined/publishClicked keeps historical sent_unconfirmed
  assert.equal(isSentUnconfirmedResult({ resJson: { status: 'ready', scheduleFailed: '11:30' } }), true);
  assert.equal(classifySlotOutcome({ sentUnconfirmed: true, resJson: { status: 'ready' } }), 'sent_unconfirmed');
  assert.equal(
    classifySlotOutcome({ resJson: { status: 'ready', published: false, scheduleAt: null, scheduleFailed: '11:30' } }),
    'sent_unconfirmed'
  );

  // 5. parseSlotOutput + publishAll ledger settlement & non-retry protection
  await withTempDir(async (tmp) => {
    const attemptSchedLog = path.join(tmp, 'zhihu.attempt1.log');
    fs.writeFileSync(attemptSchedLog, 'ready', 'utf8');
    fs.writeFileSync(
      attemptSchedLog.replace(/\.log$/, '.json'),
      JSON.stringify({ ...schedRes, sideEffect: 'draft' }),
      'utf8'
    );
    const parsedSched = parseSlotOutput({
      item: { key: 'zhihu', slot: 'zhihu', args: {} },
      code: 0,
      out: '',
      attemptFile: attemptSchedLog,
    });
    assert.equal(parsedSched.ok, true);
    assert.equal(parsedSched.sentUnconfirmed, false);
    assert.equal(classifySlotOutcome(parsedSched), 'ready');

    const deliveriesDir = path.join(tmp, 'delivs');
    const ledgersDir = path.join(tmp, 'ldgs');
    const accountsPath = path.join(tmp, 'accounts.yaml');
    const did = '2026-12-29_pk235-test';
    const dDir = path.join(deliveriesDir, did);
    fs.mkdirSync(path.join(dDir, 'media'), { recursive: true });
    fs.mkdirSync(path.join(dDir, 'body'), { recursive: true });
    fs.mkdirSync(path.join(ledgersDir, 'news'), { recursive: true });
    fs.writeFileSync(path.join(dDir, 'media', 'img-01.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    fs.writeFileSync(path.join(dDir, 'body', 'zhihu.md'), '知乎测试正文足够长的一段话用于离线测试。', 'utf8');
    fs.writeFileSync(path.join(dDir, 'body', 'weibo.md'), '微博测试正文足够长的一段话用于离线测试。', 'utf8');
    fs.writeFileSync(accountsPath, YAML.stringify({ schema: 1, accounts: {} }), 'utf8');
    fs.writeFileSync(
      path.join(dDir, 'delivery.yaml'),
      YAML.stringify({
        schema: 1,
        delivery: did,
        title: 'PK235离线测试',
        source: { id: 'news', content_key: did },
        scheduled: '2026-12-29',
        reviewed_by_human: true,
        images: ['media/img-01.png'],
        platforms: [
          { key: 'zhihu', slot: 'zhihu', label: '知乎', line: 'image', body: 'body/zhihu.md', automation: 'auto', media: 'media', title: 'PK235离线测试' },
          { key: 'weibo', slot: 'weibo', label: '微博', line: 'image', body: 'body/weibo.md', automation: 'auto', media: 'media', title: 'PK235离线测试' },
        ],
      })
    );
    fs.writeFileSync(
      path.join(ledgersDir, 'news', 'publish.yaml'),
      YAML.stringify({
        schema: 1,
        updated: '2026-12-29T00:00:00Z',
        deliveries: [
          {
            delivery: did,
            title: 'PK235离线测试',
            source_id: 'news',
            content_key: did,
            scheduled: '2026-12-29',
            reviewed_by_human: true,
            platforms: [
              { key: 'zhihu', label: '知乎', status: 'pending', url: '', note: '' },
              { key: 'weibo', label: '微博', status: 'pending', url: '', note: '' },
            ],
          },
        ],
      })
    );

    const calls = new Map();
    const res = await publishAll({
      deliveryId: did,
      silent: true,
      skipProbe: true,
      deliveriesDir,
      ledgersDir,
      accountsPath,
      _runSlot: async (item) => {
        calls.set(item.slot, (calls.get(item.slot) || 0) + 1);
        if (item.slot === 'zhihu') {
          return {
            ...item,
            ok: true,
            sentUnconfirmed: false,
            declined: 'schedule',
            sideEffect: 'draft',
            resJson: { ...schedRes, sideEffect: 'draft' },
            secs: '0.1',
            gaps: [],
            raw: '',
            tail: '',
          };
        }
        return {
          ...item,
          ok: true,
          sentUnconfirmed: true,
          sideEffect: 'publish_clicked',
          resJson: { ...unconfRes, sideEffect: 'publish_clicked' },
          secs: '0.1',
          gaps: [],
          raw: '',
          tail: '',
        };
      },
    });

    assert.equal(calls.get('zhihu'), 1);
    assert.equal(calls.get('weibo'), 1, 'sent_unconfirmed must never retry');
    const zh = res.results.find((r) => r.slot === 'zhihu');
    const wb = res.results.find((r) => r.slot === 'weibo');
    assert.equal(zh.ledgerStatus, 'filled', 'explicit non-click schedule block settles as filled');
    assert.equal(wb.ledgerStatus, 'sent_unconfirmed', 'post-click unknown settles as sent_unconfirmed');
  });
});

test('pk235: drivers enforce stateless isolation, tags readback, original check, same_publish, and explicit false', () => {
  const dv = fs.readFileSync(path.join(SKILL_DIR, 'platforms', 'douyin-video.mjs'), 'utf8');
  const di = fs.readFileSync(path.join(SKILL_DIR, 'platforms', 'douyin.mjs'), 'utf8');
  const sp = fs.readFileSync(path.join(SKILL_DIR, 'platforms', 'shipinhao.mjs'), 'utf8');
  const da = fs.readFileSync(path.join(SKILL_DIR, 'platforms', 'douyin-article.mjs'), 'utf8');
  const wa = fs.readFileSync(path.join(SKILL_DIR, 'platforms', 'weibo-article.mjs'), 'utf8');

  // The behavioral tests above exercise the shared helpers. These guards ensure
  // the auto-running entry points actually use them and register the field.
  assert.ok(dv.includes('resolveVideoTopics(args, job, bodyNorm)'));
  for (const driver of [dv, di]) {
    assert.match(driver, /expectedFields:\s*\[[^\]]*'tags'/);
    assert.ok(driver.includes('recordTopicReadback(fieldsReport, tagsSource, topicTags, topicRes)'));
    assert.doesNotMatch(driver, /fieldsReport\.applied\('tags',[^\n]+topicTags,\s*topicTags/);
  }
  assert.match(dv, /!statelessMode/);
  assert.match(dv, /Boolean\(publishSettingsRead\?\.syncOn\?\.checked\)/);
  assert.match(di, /不同时发布/);
  assert.match(di, /Boolean\(syncRes\.wasChecked\)/);

  // Require an explicit false branch, source provenance, and a separate unset path.
  for (const [driver, fallback] of [[dv, 'job'], [di, 'job'], [da, 'args']]) {
    assert.ok(driver.includes('if (args.aiGenerated === false || job?.fields?.ai_generated === false) {'));
    assert.ok(driver.includes("fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || '" + fallback + "', false, false)"));
    assert.ok(driver.includes("fieldsReport.skippedUnset('ai_generated', 'unset')"));
  }

  assert.match(sp, /job\.fields\?\.hide_location !== undefined/);
  assert.match(sp, /if\s*\(\s*wantOriginal\s*\)\s*\{\s*await setOriginalDeclare\(page\)\.then\(\(r\)\s*=>\s*\{\s*originalRes = r;\s*\}\);/);
  assert.match(sp, /if \(originalRes\?\.ok && originalRes\?\.checked === true\) \{\s*fieldsReport\.applied\('original',/);
  assert.doesNotMatch(sp, /fieldsReport\.applied\('original',[^\n]*true,\s*true\);/);
  assert.ok(sp.includes("fieldsReport.applied('hide_location', job?.field_sources?.hide_location || 'args', false, false, locTxt || 'not_hidden')"));
  assert.ok(sp.includes("fieldsReport.applied('original', job?.field_sources?.original || 'args', false, false)"));

  // A checked draft triggers a warning and remains unset in the receipt.
  assert.match(wa, /if \(pageChecked\) \{\s*warn\(STEP, '[^']*仅粉丝阅读全文[^']*草稿恢复[^']*未设 fans_only_read[^']*人工核对'/);
  assert.ok(wa.includes("fieldsReport.skippedUnset('fans_only_read', 'unset')"));
});

test('pk235: new test suite is clean under secret-scanner', () => {
  const selfSrc = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
  const hits = scanText(selfSrc);
  assert.deepEqual(hits, [], `unexpected secret-scanner hits: ${JSON.stringify(hits)}`);
});
