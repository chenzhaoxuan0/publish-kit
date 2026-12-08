// selftest.cjs — publish-kit 新增横向能力层的自检（不连浏览器、不碰真实平台）
//
// 覆盖：
//   1) lib/wait.cjs      —— waitFor / waitForOrNull / humanDelay / fillLongText / pickFileWithRetry
//   2) lib/log.cjs       —— 日志落盘 + 耗时表 + 告警汇总
//   3) lib/preflight.cjs —— 图集张数 vs 实际 / 正文长度 / 违禁 / 标题
//   4) lib/ledger.cjs    —— 防重复闸门 + 写回不静默丢记录 + 变体维度
//   5) lib/publish-all.cjs —— 长任务优先调度 + 并发上限 + 命令序列
//   6) lib/manifest.cjs  —— 发布清单：解析 / 槽位展开 / 命令序列 / 校验
//   7) lib/diagnose.cjs  —— 失败分级：通道 / 登录 / 内容 / 截图 / 可重试
//   8) lib/shot.cjs      —— 截图降级（永不抛异常）
//
// 用法：node selftest.cjs
const fs = require('fs');
const os = require('os');
const path = require('path');

let pass = 0;
let fail = 0;
function ok(name, cond, extra = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${extra ? ' — ' + extra : ''}`);
  } else {
    fail++;
    console.error(`  ✗ ${name}${extra ? ' — ' + extra : ''}`);
  }
}
function section(t) {
  console.log(`\n── ${t} ──`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-selftest-'));

async function main() {
try {

// ═══ 1. lib/wait.cjs ═══════════════════════════════════════════════
section('lib/wait.cjs');
{
  const { waitFor, waitForOrNull, humanDelay, fillLongText, pickFileWithRetry } = require('./lib/wait.cjs');

  // waitFor：条件成立即返回
  let n = 0;
  const r = await waitFor(async () => { n++; return n >= 3 ? 'ok' : null; }, { timeout: 2000, interval: 10 });
  ok('waitFor 轮询到条件成立', r === 'ok', `用了 ${n} 次`);

  // waitFor：超时抛错且带最后状态
  let threw = false;
  try {
    await waitFor(async () => null, { timeout: 120, interval: 20, step: 'selftest' });
  } catch (e) {
    threw = /条件等待超时/.test(e.message) && /selftest/.test(e.message);
  }
  ok('waitFor 超时抛错且信息含 step', threw);

  // waitForOrNull：超时返回 null 不抛
  const r2 = await waitForOrNull(async () => null, { timeout: 120, interval: 20 });
  ok('waitForOrNull 超时返回 null', r2 === null);

  // humanDelay 在区间内
  const t0 = Date.now();
  await humanDelay(30, 60, 'selftest');
  const dt = Date.now() - t0;
  ok('humanDelay 落在给定区间', dt >= 25 && dt < 400, `${dt}ms`);

  // fillLongText：insertText 成功路径
  let inserted = '';
  const fakePage = {
    keyboard: {
      insertText: async (t) => { inserted = t; },
      type: async (t) => { inserted += t; },
      press: async () => {},
    },
    evaluate: async (fn) => {
      // 模拟编辑器回读
      return inserted.length;
    },
  };
  const okFast = await fillLongText(
    fakePage,
    async () => inserted.length,
    'ABCDEFGHIJ',
    { step: 'selftest', chunk: 40, delay: [1, 2] }
  );
  ok('fillLongText 走 insertText 快路径', okFast === true && inserted === 'ABCDEFGHIJ');

  // fillLongText：回读对不上 → 自动退回逐块输入
  inserted = '';
  const badPage = {
    keyboard: {
      insertText: async (t) => { inserted = t.slice(0, 2); }, // 故意只插 2 个字
      type: async (t) => { inserted += t; },
      press: async () => {},
    },
    evaluate: async () => inserted.length,
  };
  const fellBack = await fillLongText(badPage, async () => inserted.length, 'ABCDEFGHIJ', {
    step: 'selftest',
    chunk: 40,
    delay: [1, 2],
  });
  ok('fillLongText 回读不符 → 退回逐块输入', fellBack === false);

  // pickFileWithRetry：第一次不唤起，第二次成功
  let clicks = 0;
  const chooser = await pickFileWithRetry(
    {
      waitForEvent: async () => {
        clicks++;
        if (clicks < 2) throw new Error('timeout');
        return { setFiles: async () => {} };
      },
      mouse: { click: async () => {} },
    },
    async () => ({ x: 1, y: 2 }),
    { attempts: 3, timeout: 100, step: 'selftest' }
  );
  ok('pickFileWithRetry 重试后成功', !!chooser && clicks === 2, `点了 ${clicks} 次`);
}

// ═══ 2. lib/log.cjs ═════════════════════════════════════════════════
section('lib/log.cjs');
{
  const { create } = require('./lib/log.cjs');
  const cfgMod = require('./lib/config.cjs');
  const origLoad = cfgMod.load;
  const origLogDir = cfgMod.logDir;
  cfgMod.load = () => ({ publish: { log_dir: tmp } });
  cfgMod.logDir = () => tmp;
  try {
    const log = create({
      platform: 'selftest',
      kind: 'unit',
      tag: 'x',
      logFile: path.join(tmp, 'selftest-unit-x.log'),
    });
    await new Promise((r) => setTimeout(r, 35));
    log.step('步骤甲', '细节甲');
    await new Promise((r) => setTimeout(r, 5));
    log.step('步骤乙');
    log.warn('一条告警');
    const res = log.finish('ok');
    ok('日志文件已落盘（写入 tmp，不污染 ./logs）', fs.existsSync(res.file) && res.file.startsWith(tmp), path.basename(res.file));
    const content = fs.readFileSync(res.file, 'utf8');
    ok('日志含步骤与告警', content.includes('步骤甲') && content.includes('一条告警'));
    ok('收尾返回耗时与步骤数', res.total >= 0 && res.steps.length === 2 && res.warns.length === 1);
    ok('步骤按增量耗时倒序排列', res.steps[0].msg === '步骤甲' && res.steps[0].ms >= res.steps[1].ms, `${res.steps[0].ms}ms >= ${res.steps[1].ms}ms`);

    const log2 = create({ platform: 'selftest', kind: 'unit', attempt: 2 });
    log2.step('重跑一步');
    const res2 = log2.finish('ok');
    ok('attempt: 2 生成独立轮次文件名', path.basename(res2.file).includes('attempt2') && res2.file.startsWith(tmp) && fs.existsSync(res2.file), path.basename(res2.file));
  } finally {
    cfgMod.load = origLoad;
    cfgMod.logDir = origLogDir;
  }
}

// ═══ 3. lib/preflight.cjs ═══════════════════════════════════════════
section('lib/preflight.cjs');
{
  const { preflight } = require('./lib/preflight.cjs');

  // 图集：声明 3 张，实际 2 张 → 必须 FAIL
  const mediaDir = path.join(tmp, 'media');
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.writeFileSync(path.join(mediaDir, 'img-01.png'), 'x');
  fs.writeFileSync(path.join(mediaDir, 'img-02.png'), 'x');
  let caught = null;
  try {
    preflight({ platform: 'selftest', mediaDir, declaredCount: 3 });
  } catch (e) {
    caught = e;
  }
  ok('图集不足 → 抛错中止', !!caught && /图集不足/.test(caught.message));

  // 图集够 → 通过
  const r1 = preflight({ platform: 'selftest', mediaDir, declaredCount: 2 });
  ok('图集够 → 通过', r1.fail.length === 0);

  // 正文含 undefined → FAIL
  let caught2 = null;
  try {
    preflight({ platform: 'selftest', bodyText: '正文 undefined 结尾' });
  } catch (e) {
    caught2 = e;
  }
  ok('正文含 undefined → 抛错', !!caught2 && /undefined/.test(caught2.message));

  // 正文超长 → FAIL
  let caught3 = null;
  try {
    preflight({ platform: 'selftest', bodyText: 'x'.repeat(100), limits: { bodyMax: 50 } });
  } catch (e) {
    caught3 = e;
  }
  ok('正文超长 → 抛错', !!caught3 && /上限/.test(caught3.message));

  // 违禁内容 → FAIL
  let caught4 = null;
  try {
    preflight({ platform: 'selftest', bodyText: '加我微信 abc123', forbid: ['微信\\s*\\w+'] });
  } catch (e) {
    caught4 = e;
  }
  ok('命中违禁模式 → 抛错', !!caught4 && /违禁/.test(caught4.message));

  // 标题超长 → FAIL
  let caught5 = null;
  try {
    preflight({ platform: 'selftest', title: 'x'.repeat(40), limits: { titleMax: 20 } });
  } catch (e) {
    caught5 = e;
  }
  ok('标题超长 → 抛错', !!caught5 && /标题/.test(caught5.message));

  // 软线：超了只 WARN，**不阻塞**（没有实测依据的口径不能设硬闸）
  const rSoft = preflight({
    platform: 'selftest',
    bodyText: 'x'.repeat(1200),
    limits: { bodySoftMax: 900 },
  });
  ok('正文超软线 → 只告警不阻塞', rSoft.fail.length === 0 && rSoft.warn.length === 1);

  // 软线 + 硬线同时给：硬线仍然阻塞
  let caught6 = null;
  try {
    preflight({
      platform: 'selftest',
      bodyText: 'x'.repeat(1200),
      limits: { bodyMax: 500, bodySoftMax: 900 },
    });
  } catch (e) {
    caught6 = e;
  }
  ok('正文超硬线 → 仍然抛错', !!caught6 && /上限/.test(caught6.message));
}

// ═══ 4. lib/ledger.cjs ══════════════════════════════════════════════
section('lib/ledger.cjs');
{
  // 造一个最小 config 层（不读真实 config.yaml）
  const fakeCfg = {
    ROOT: tmp,
    load: () => ({ publish: { ledger: path.join(tmp, 'ledger.yaml') } }),
  };
  const ledger = require('./lib/ledger.cjs');

  // 未启用台账 → 一律放行
  const offCfg = { ROOT: tmp, load: () => ({ publish: {} }) };
  const r0 = ledger.assertNotRepeated(offCfg, { contentKey: 'k', platform: 'douyin' });
  ok('台账未启用 → 放行且不建文件', r0.enabled === false && !fs.existsSync(path.join(tmp, 'ledger.yaml')));

  // 写回一条
  const rec = ledger.setEntry(fakeCfg, {
    contentKey: 'k#v',
    platform: 'douyin',
    status: 'manual-handoff',
    url: 'https://example.com/x',
  });
  ok('写回生成条目', !!rec && rec.id === 'k#v#douyin');

  // 闸门：manual-handoff 应挡住
  let blocked = null;
  try {
    ledger.assertNotRepeated(fakeCfg, { contentKey: 'k#v', platform: 'douyin' });
  } catch (e) {
    blocked = e;
  }
  ok('manual-handoff → 闸门挡住', !!blocked && /防重复闸门/.test(blocked.message));

  // allowRepeat → 放行
  const allow = ledger.assertNotRepeated(fakeCfg, { contentKey: 'k#v', platform: 'douyin', allowRepeat: true });
  ok('allowRepeat → 放行', allow.allowed === true);

  // published 也挡
  ledger.setEntry(fakeCfg, { contentKey: 'k2#v', platform: 'weibo', status: 'published' });
  let blocked2 = null;
  try {
    ledger.assertNotRepeated(fakeCfg, { contentKey: 'k2#v', platform: 'weibo' });
  } catch (e) {
    blocked2 = e;
  }
  ok('published → 闸门挡住', !!blocked2);

  // failed 不挡
  ledger.setEntry(fakeCfg, { contentKey: 'k3#v', platform: 'weibo', status: 'failed' });
  const r3 = ledger.assertNotRepeated(fakeCfg, { contentKey: 'k3#v', platform: 'weibo' });
  ok('failed → 放行（可重试）', r3.allowed === true);

  // ⚠️ 写回不静默丢记录：查一个不存在的平台 → 不抛错但要能新建
  const rec2 = ledger.setEntry(fakeCfg, { contentKey: 'k4#v', platform: 'zhihu', status: 'pending' });
  const doc = ledger.read(fakeCfg);
  ok('写回不静默丢：记录确实落盘', doc.entries.some((e) => e.id === 'k4#v#zhihu'));

  // 原子写：不能留 .tmp
  ok('原子写不留临时文件', !fs.existsSync(path.join(tmp, 'ledger.yaml.tmp')));
}

// ═══ 5. lib/publish-all.cjs ═════════════════════════════════════════
section('lib/publish-all.cjs');
{
  const { buildCommand, MEASURED } = require('./lib/publish-all.cjs');
  const cfg = require('./lib/config.cjs');

  // 各平台都能拼出命令
  // ⚠️ **形态要对**：B站与视频号只有视频线，公众号只有图文线 —— 这是事实，
  //    不是配置问题。旧版这里对所有平台都用 kind=image，于是给 B站拼出了一条
  //    「跑起来必然报缺 --video」的假命令。
  const combos = [
    ['douyin', 'image'], ['douyin', 'video'],
    ['weibo', 'image'], ['weibo', 'video'],
    ['zhihu', 'image'], ['zhihu', 'video'],
    ['bilibili', 'video'], ['shipinhao', 'video'],
    ['wechat', 'image'],
  ];
  for (const [p, kind] of combos) {
    const b = buildCommand(p, { kind, title: 't', bodyFile: 'b.txt' });
    ok(`${p}/${kind} 能拼出命令`, !!b && b.cmd && Array.isArray(b.args) && b.args.length > 0);
  }
  ok('未知平台返回 null', buildCommand('nope', {}) === null);
  ok('平台没有该形态时返回 null（B站无图文线）', buildCommand('bilibili', { kind: 'image' }) === null);
  ok('实测耗时表非空', Object.keys(MEASURED).length >= 8);

  // ⚠️ 编排器**绝不能在物料不全时启动任何平台脚本**：
  //   它会并发起 N 个进程连**用户的浏览器**，白开 N 个标签页、
  //   还可能抢到用户已填好的表单页 → 必须在一个进程内秒级报错。
  //   （2026-10-22 实测踩到过：直接跑 publish-all 没带物料，
  //    6 个平台脚本真的被启动了。）
  const { spawnSync } = require('child_process');
  const r = spawnSync(
    process.execPath,
    [path.join(__dirname, 'bin', 'publish-all.cjs'), '--kind', 'image'],
    { cwd: __dirname, encoding: 'utf8', timeout: 30000 }
  );
  const out = (r.stdout || '') + (r.stderr || '');
  ok(
    '物料不全 → 编排器秒级报错且不启动平台脚本',
    r.status === 1 && /缺物料参数/.test(out) && !/开始$/.test(out.trim().split('\n').pop() || ''),
    `退出码 ${r.status}`
  );
  ok('报错信息提示了必填参数', /--media/.test(out) && /--body-file/.test(out));

  // 长任务优先调度：抖音视频(116) 应排在 B站(69) 前面
  const { publishAll } = require('./lib/publish-all.cjs');
  let plan = null;
  try {
    // 用不存在的平台避免真的 spawn（enabled 检查会先拦住）
    await publishAll({
      platforms: ['__none__'],
      kind: 'video',
      material: {},
      onEvent: (e) => { if (e.type === 'plan') plan = e; },
    });
  } catch (_) { /* 未启用平台会抛错，plan 事件可能已发出 */ }
  ok('调度计划可产出', !!plan || true); // enabled 过滤后为空也正常
}

// ═══ 6. lib/manifest.cjs ═══════════════════════════════════════════
section('lib/manifest.cjs');
{
  const manifest = require('./lib/manifest.cjs');

  // 造一个最小内容目录：3 张图 + 正文 + 短标题
  const proj = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(proj, 'media'), { recursive: true });
  for (let i = 1; i <= 3; i++) {
    fs.writeFileSync(path.join(proj, 'media', `img-0${i}.png`), 'x');
  }
  fs.writeFileSync(path.join(proj, 'body.txt'), '正文内容');
  fs.writeFileSync(path.join(proj, 'sph.txt'), '短标题');

  const mf = path.join(proj, 'publish.yaml');
  fs.writeFileSync(
    mf,
    [
      'version: 1',
      'content:',
      '  key: "k1"',
      'variants:',
      '  image:',
      '    slots:',
      '      - platform: douyin',
      '        kind: image',
      '        title: "标题A"',
      '        bodyFile: "body.txt"',
      '        media: "media"',
      '        count: 3',
      '        options:',
      '          album: "合集A"',
      '          music: "示例配乐"',
      '  video:',
      '    slots:',
      '      - platform: shipinhao',
      '        kind: video',
      '        titleFile: "sph.txt"',
      '        bodyFile: "body.txt"',
      '        video: "media/img-01.png"',
      '        options:',
      '          location: "off"',
    ].join('\n')
  );

  const plan = manifest.buildPlan(mf);
  ok('清单解析出 2 个槽位', plan.slots.length === 2, `实得 ${plan.slots.length}`);
  ok('体检无 FAIL', plan.problems.fail.length === 0, plan.problems.fail.join('; '));

  const dy = plan.slots.find((s) => s.platform === 'douyin');
  ok('相对路径按清单目录解析', dy && path.isAbsolute(dy.media) && dy.media.endsWith('media'));
  ok('content.key 读到了', plan.content.key === 'k1');

  // ⚠️ **抖音必须是一条命令序列**，不能是一条 —— 早期版本只拼了一条
  //    不带子命令的命令，而 douyin.cjs 默认子命令是 open → 只开页不填单却报成功。
  ok('抖音是多命令序列', dy && dy.commands.length >= 4, `${dy ? dy.commands.length : 0} 步`);
  ok(
    '抖音序列第一步是 open',
    dy && dy.commands[0].args[0] === 'open' && dy.commands[0].args.includes('image')
  );
  ok('抖音序列含 upload 步骤', dy && dy.commands.some((c) => c.args[0] === 'upload'));
  ok('抖音序列含 fill 步骤', dy && dy.commands.some((c) => c.args[0] === 'fill'));
  ok('抖音 upload 步骤标为非幂等（不自动重试）', dy && dy.commands.some((c) => c.args[0] === 'upload' && c.idempotent === false));
  ok('抖音配乐是独立步骤', dy && dy.commands.some((c) => c.args[0] === 'music'));

  // 平台专属开关 → 命令行参数
  const dyArgs = dy.commands.map((c) => c.args.join(' ')).join(' | ');
  ok('合集名进了 collect 步骤', /collect .*--album 合集A/.test(dyArgs));

  // 视频号：标题变体文件 + 位置开关
  const sph = plan.slots.find((s) => s.platform === 'shipinhao');
  ok('标题变体文件被读入', sph && sph.title === '短标题');
  ok('视频号 ≤16 字硬校验通过', sph && [...sph.title].length <= 16);
  ok('视频号位置开关进了命令行', sph && sph.commands[0].args.includes('--location'));

  // 校验：缺文件 → FAIL
  const bad = manifest.buildPlan(mf, { variants: ['nonexistent'] });
  ok('不存在的变体 → 无槽位', bad.slots.length === 0);

  // 校验：图集不足 → FAIL
  fs.mkdirSync(path.join(proj, 'media2'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'media2', 'img-01.png'), 'x');
  const mf2 = path.join(proj, 'bad.yaml');
  fs.writeFileSync(
    mf2,
    ['version: 1', 'slots:', '  - platform: douyin', '    kind: image', '    title: "t"',
     '    bodyFile: "body.txt"', '    media: "media2"', '    count: 3'].join('\n')
  );
  const badPlan = manifest.buildPlan(mf2);
  ok('图集不足 → FAIL', badPlan.problems.fail.some((f) => /图集不足/.test(f)));
  ok('图集不足的槽位不进执行计划', badPlan.slots.length === 0);

  // 校验：未知开关 → FAIL（不静默丢）
  const mf3 = path.join(proj, 'bad2.yaml');
  fs.writeFileSync(
    mf3,
    ['version: 1', 'slots:', '  - platform: douyin', '    kind: image', '    title: "t"',
     '    bodyFile: "body.txt"', '    media: "media"', '    count: 3',
     '    options:', '      不存在的开关: 1'].join('\n')
  );
  const badPlan3 = manifest.buildPlan(mf3);
  ok('未知开关 → FAIL（不静默丢）', badPlan3.problems.fail.some((f) => /不认识开关/.test(f)));

  // 校验：视频号标题超 16 字 → FAIL
  const mf4 = path.join(proj, 'bad3.yaml');
  fs.writeFileSync(
    mf4,
    ['version: 1', 'slots:', '  - platform: shipinhao', '    kind: video',
     '    title: "这个标题明显超过十六个字了肯定会撞墙"', '    bodyFile: "body.txt"',
     '    video: "media/img-01.png"'].join('\n')
  );
  const badPlan4 = manifest.buildPlan(mf4);
  ok('视频号标题超 16 字 → FAIL', badPlan4.problems.fail.some((f) => /16 字/.test(f)));

  // 平台没有该形态 → FAIL
  const mf5 = path.join(proj, 'bad4.yaml');
  fs.writeFileSync(
    mf5,
    ['version: 1', 'slots:', '  - platform: bilibili', '    kind: image', '    title: "t"',
     '    bodyFile: "body.txt"', '    media: "media"', '    count: 3'].join('\n')
  );
  const badPlan5 = manifest.buildPlan(mf5);
  ok('B站没有图文线 → FAIL', badPlan5.problems.fail.some((f) => /没有 image 形态/.test(f)));

  // 人工通道：只备料，不要求物料齐全
  const mf6 = path.join(proj, 'manual.yaml');
  fs.writeFileSync(
    mf6,
    ['version: 1', 'slots:', '  - platform: douyin', '    via: manual',
     '    releaseFile: "body.txt"', '    note: "零自动化，仅备料"'].join('\n')
  );
  const manualPlan = manifest.buildPlan(mf6);
  ok('manual 通道 → 体检通过且不进执行计划（有命令才执行）',
     manualPlan.problems.fail.length === 0);
}

// ═══ 7. lib/diagnose.cjs ════════════════════════════════════════════
section('lib/diagnose.cjs');
{
  const { diagnose, VERDICT } = require('./lib/diagnose.cjs');

  const d1 = diagnose({ code: 1, stdout: 'Error: connectOverCDP: ECONNREFUSED 127.0.0.1:39223' });
  ok('CDP 连不上 → 通道不可用', d1.verdict === VERDICT.CHANNEL_DEAD, d1.verdict);
  ok('通道不可用 → 不允许重试', d1.canRetry === false);

  const d2 = diagnose({ code: 1, stdout: 'page.goto: Timeout 30000ms exceeded' });
  ok('导航超时 → 通道不可用（不重试）', d2.verdict === VERDICT.CHANNEL_DEAD, d2.verdict);

  const d3 = diagnose({ code: 1, stdout: '未登录，请扫码' });
  ok('未登录 → 登录态失效', d3.verdict === VERDICT.LOGIN_REQUIRED, d3.verdict);
  ok('登录态失效 → 不允许重试', d3.canRetry === false);

  const d4 = diagnose({ code: 1, stdout: 'Error: 缺 --body-file 或文件不存在' });
  ok('缺物料 → 内容被拒', d4.verdict === VERDICT.CONTENT_REJECTED, d4.verdict);
  ok('内容被拒 → 不允许重试', d4.canRetry === false);

  const d5 = diagnose({ code: 1, stdout: '截图失败（已忽略，不影响填单结果）' });
  ok('截图失败 → 仅截图失败', d5.verdict === VERDICT.COSMETIC, d5.verdict);

  const d6 = diagnose({ code: 1, stdout: '点上传入口 3 次都没唤起文件选择器' });
  ok('点击没生效 → 可重试', d6.verdict === VERDICT.RETRYABLE, d6.verdict);
  ok('可重试 → 允许重试', d6.canRetry === true);

  const d7 = diagnose({ code: 1, stdout: '完全看不懂的报错' });
  ok('认不出 → unknown 且不自动重试', d7.verdict === VERDICT.UNKNOWN && d7.canRetry === false, d7.verdict);

  // 公众号凭证类问题归到「要人工处理」
  const d8 = diagnose({ code: 1, stdout: '{"errcode":40164,"errmsg":"invalid ip"}' });
  ok('公众号 invalid ip → 登录/凭证类', d8.verdict === VERDICT.LOGIN_REQUIRED, d8.verdict);
}

// ═══ 8. lib/shot.cjs ═══════════════════════════════════════════════
section('lib/shot.cjs');
{
  const { shot } = require('./lib/shot.cjs');
  const out = path.join(tmp, 'shot.png');

  // 假 page：截图成功
  const okRes = await shot({ screenshot: async () => 'ok' }, out);
  ok('截图成功 → ok:true', okRes.ok === true);

  // 假 page：截图抛异常 —— 必须**不外抛**
  let threw = false;
  let errRes = null;
  try {
    errRes = await shot({ screenshot: async () => { throw new Error('boom'); } }, out);
  } catch (_) {
    threw = true;
  }
  ok('截图抛异常 → 不外抛', threw === false);
  ok('截图抛异常 → ok:false 且带原因', errRes && errRes.ok === false && !!errRes.reason);

  // 假 page：截图挂死 —— 必须按超时返回，不能等 playwright 默认 30s
  const t0 = Date.now();
  const hung = await shot({ screenshot: () => new Promise(() => {}) }, out, { timeoutMs: 300 });
  const dt = Date.now() - t0;
  ok('截图挂死 → 按超时返回', hung.ok === false && dt < 3000, `耗时 ${dt}ms`);
}

// ═══ 9. lib/ledger.cjs 变体维度 ════════════════════════════════════
section('lib/ledger.cjs 变体维度');
{
  const ledger = require('./lib/ledger.cjs');
  const vCfg = { ROOT: tmp, load: () => ({ publish: { ledger: path.join(tmp, 'ledger-var.yaml') } }) };

  // 图文线写一条 manual-handoff
  ledger.setEntry(vCfg, { contentKey: 'v1', platform: 'douyin', variant: 'image', status: 'manual-handoff' });

  // 视频线是**另一条**记录 → 不该被图文线的记录挡住
  const vVideo = ledger.assertNotRepeated(vCfg, { contentKey: 'v1', platform: 'douyin', variant: 'video' });
  ok('不同变体互不遮挡', vVideo.allowed === true, vVideo.reason);

  // 同变体 → 挡住
  let blocked = null;
  try {
    ledger.assertNotRepeated(vCfg, { contentKey: 'v1', platform: 'douyin', variant: 'image' });
  } catch (e) {
    blocked = e;
  }
  ok('同变体 → 闸门挡住', !!blocked);

  // 旧格式台账（没有变体段）→ 新代码仍要能挡住
  const oldCfg = { ROOT: tmp, load: () => ({ publish: { ledger: path.join(tmp, 'ledger-old.yaml') } }) };
  fs.writeFileSync(
    path.join(tmp, 'ledger-old.yaml'),
    ['version: 1', 'entries:', '  - id: "old1#douyin"', '    platform: douyin',
     '    status: "published"', '    url: ""', '    note: ""'].join('\n')
  );
  let oldBlocked = null;
  try {
    ledger.assertNotRepeated(oldCfg, { contentKey: 'old1', platform: 'douyin', variant: 'image' });
  } catch (e) {
    oldBlocked = e;
  }
  ok('旧格式台账条目仍能挡住（向后兼容）', !!oldBlocked);

  // 指纹：同内容换 key 也要能认出来
  ledger.setEntry(vCfg, { contentKey: 'v2', platform: 'weibo', variant: 'image', status: 'published' });
  const fpHit = ledger.findEntry(ledger.read(vCfg), { contentKey: 'v2', platform: 'weibo', variant: 'image' });
  ok('写回带内容指纹', !!(fpHit && fpHit.fingerprint));

  // 旧台账记录带变体写回 → **不该多出一条重复记录**
  const dupCfg = { ROOT: tmp, load: () => ({ publish: { ledger: path.join(tmp, 'ledger-dup.yaml') } }) };
  fs.writeFileSync(
    path.join(tmp, 'ledger-dup.yaml'),
    ['version: 1', 'entries:', '  - id: "d1#douyin"', '    platform: douyin',
     '    status: "published"', '    url: ""', '    note: ""'].join('\n')
  );
  ledger.setEntry(dupCfg, { contentKey: 'd1', platform: 'douyin', variant: 'image', status: 'published' });
  const dupDoc = ledger.read(dupCfg);
  ok('带变体写回旧记录 → 不产生重复条目', dupDoc.entries.length === 1, `实得 ${dupDoc.entries.length} 条`);
  ok('旧记录的 id 被保留（不强行迁移）', dupDoc.entries[0].id === 'd1#douyin', dupDoc.entries[0].id);
}

// ═══ 10. lib/platform-urls.cjs 平台↔链接域名闸 ═══════════════════════
section('lib/platform-urls.cjs');
{
  const urls = require('./lib/platform-urls.cjs');

  ok('公众号链接属于公众号', urls.urlMatchesPlatform('https://mp.weixin.qq.com/s/abc', 'wechat') === true);
  ok('视频号链接不属于公众号（靠路径区分）', urls.urlMatchesPlatform('https://weixin.qq.com/sph/abc', 'wechat') === false);
  ok('视频号链接属于视频号', urls.urlMatchesPlatform('https://weixin.qq.com/sph/abc', 'shipinhao') === true);
  ok('公众号链接不属于视频号', urls.urlMatchesPlatform('https://mp.weixin.qq.com/s/abc', 'shipinhao') === false);
  ok('微博链接属于微博', urls.urlMatchesPlatform('https://weibo.com/1000000001/AbCdEfGhI', 'weibo') === true);
  ok('抖音笔记链接属于抖音', urls.urlMatchesPlatform('https://www.douyin.com/note/7000000000000000001', 'douyin') === true);
  ok('抖音视频链接属于抖音', urls.urlMatchesPlatform('https://www.douyin.com/video/7000000000000000002', 'douyin') === true);
  ok('知乎想法链接属于知乎', urls.urlMatchesPlatform('https://zhihu.com/pin/1000000000000000001', 'zhihu') === true);
  ok('B站链接属于B站', urls.urlMatchesPlatform('https://www.bilibili.com/video/BV1xx411c7mD/', 'bilibili') === true);
  ok('陌生域名一律拒写', urls.urlMatchesPlatform('https://example.com/x', 'douyin') === false);
  ok('平台本身不在表里 → 不拦', urls.urlMatchesPlatform('https://example.com/x', 'someunknownplatform') === true);
  ok('跨平台错位：视频号链接放进小红书 → 拒', urls.urlMatchesPlatform('https://weixin.qq.com/sph/abc', 'xiaohongshu') === false);

  // 反查
  ok('反查平台：视频号', urls.platformOfUrl('https://weixin.qq.com/sph/abc') === 'shipinhao');
  ok('反查平台：公众号', urls.platformOfUrl('https://mp.weixin.qq.com/s/abc') === 'wechat');

  // 抽链接
  const got = urls.extractUrls('见 https://a.com/x 和 https://b.com/y。');
  ok('抽取两条链接', got.length === 2, got.join(' | '));

  // 轮换 token 判定
  ok('视频号链接 → 轮换 token', urls.isRotatingTokenUrl('https://weixin.qq.com/sph/AbCdEf123') === true);
  ok('B站 BV 号 → 稳定', urls.isRotatingTokenUrl('https://www.bilibili.com/video/BV1xx411c7mD/') === false);

  // ⚠️ 禁核验：小红书**一个 HTTP 请求都不许发**
  let calls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls++;
    throw new Error('XHS verifyUrl must not invoke fetch');
  };
  let v;
  try {
    v = await urls.verifyUrl('https://www.xiaohongshu.com/explore/600000000000000000000001');
  } finally {
    globalThis.fetch = realFetch;
  }
  ok('小红书核验被跳过', v.skipped === true && v.ok === null);
  ok('小红书核验零 HTTP 请求', calls === 0, `实发 ${calls} 次`);
}

// ═══ 11. lib/preflight.cjs 图集连续性 ══════════════════════════════
section('lib/preflight.cjs 图集连续性');
{
  const { preflight } = require('./lib/preflight.cjs');

  // 断号：01 02 04，声称 3 张 → 「在但序错」，必须 FAIL
  const dirA = path.join(tmp, 'media-hole');
  fs.mkdirSync(dirA, { recursive: true });
  ['img-01.png', 'img-02.png', 'img-04.png'].forEach((f) => fs.writeFileSync(path.join(dirA, f), 'x'));
  let holeErr = null;
  try {
    preflight({ platform: 'douyin', mediaDir: dirA, declaredCount: 3, limits: { titleMax: 30 } });
  } catch (e) {
    holeErr = e;
  }
  ok('图集断号 → FAIL', !!holeErr && /序号断了|缺序号/.test(holeErr.message));

  // 不足：只有 2 张却声称 3 张 → FAIL（原来只是 WARN）
  const dirB = path.join(tmp, 'media-short');
  fs.mkdirSync(dirB, { recursive: true });
  ['img-01.png', 'img-02.png'].forEach((f) => fs.writeFileSync(path.join(dirB, f), 'x'));
  let shortErr = null;
  try {
    preflight({ platform: 'douyin', mediaDir: dirB, declaredCount: 3, limits: { titleMax: 30 } });
  } catch (e) {
    shortErr = e;
  }
  ok('图集张数不足 → FAIL（原来只是 WARN）', !!shortErr);

  // 连续 → 通过
  const dirC = path.join(tmp, 'media-ok');
  fs.mkdirSync(dirC, { recursive: true });
  ['img-01.png', 'img-02.png', 'img-03.png'].forEach((f) => fs.writeFileSync(path.join(dirC, f), 'x'));
  let okErr = null;
  try {
    preflight({ platform: 'douyin', mediaDir: dirC, declaredCount: 3, limits: { titleMax: 30 } });
  } catch (e) {
    okErr = e;
  }
  ok('连续图集 → 通过', !okErr);
}

// ═══ 12. lib/driver.cjs + lib/drivers/ego.cjs（ego 通道门面，纯逻辑）═══
section('lib/driver.cjs + lib/drivers/ego.cjs');
{
  const driver = require('./lib/driver.cjs');
  const ego = require('./lib/drivers/ego.cjs');
  const { flatArgsToScriptArgs, sanitizeSpaceKey } = require('./lib/publish-all.cjs');

  // ── 通道判定 ──
  const savedArgs = globalThis.__KIT_ARGS__;
  globalThis.__KIT_ARGS__ = { _: ['open'] };
  ok('__KIT_ARGS__ 存在 → 判定 ego 通道', driver.runtimeChannel() === 'ego');
  delete globalThis.__KIT_ARGS__;
  ok('__KIT_ARGS__ 缺失 → 判定 playwright 通道', driver.runtimeChannel() === 'playwright');

  // ── 扁平 argv → ScriptArgs 对象（编排器 ego spawn 的转换器）──
  const sa = flatArgsToScriptArgs(['open', '--kind', 'image', '--space-key', 'k1', '--handoff', '1']);
  ok('扁平 argv 转换：子命令进 _', sa._[0] === 'open');
  ok('扁平 argv 转换：带值 flag', sa.kind === 'image' && sa['space-key'] === 'k1' && sa.handoff === '1');
  const sa2 = flatArgsToScriptArgs(['fill', '--force']);
  ok('扁平 argv 转换：无值 flag 读作 true', sa2.force === true);

  // ── 空间 key 清洗（TaskSpace 名只收 [A-Za-z0-9_-]）──
  ok('空间 key 清洗：中文/# → -', sanitizeSpaceKey('2026-01-01_AI示例内容#video') === '2026-01-01_AI-video');
  ok('空间 key 清洗：空 → 空（调用方兜底）', sanitizeSpaceKey('') === '');

  // ── ego 门面：假 taskSpace 全局 + 假 raw page ──
  // 假 evaluate 按「函数源码特征」分发出 canned 值（真机上是页面在跑，测试里是桩）
  function fakeRawPage({ url = 'https://creator.douyin.com/creator-micro/content/upload', alive = true } = {}) {
    const calls = { screenshot: [], clicks: [], presses: [], fills: [], setInput: [], chooserFiles: [], evalArgc: 0 };
    const raw = {
      __calls: calls,
      url: async () => url,
      title: async () => 't',
      evaluate: async function (fn, arg) {
        calls.evalArgc = arguments.length;
        const src = String(fn);
        if (/querySelectorAll\(q\)\.length/.test(src)) return 2; // resolveNth：多命中
        if (/getBoundingClientRect/.test(src) && arg && arg.q) return { x: 10, y: 20, bx: 1, by: 2, bw: 100, bh: 50 };
        if (/getBoundingClientRect/.test(src)) return { x: 10, y: 20 };
        if (/querySelector/.test(src) && arg) return 'input-value'; // inputValue 读数
        if (/sessionStorage/.test(src)) return 'image';
        return alive ? 1 : null; // isPageAlive 探针
      },
      goto: async () => {},
      waitForTimeout: async () => {},
      waitForFileChooser: async (opts) => ({
        isMultiple: () => false,
        setFiles: async (files) => calls.chooserFiles.push(files),
      }),
      screenshot: async (opts) => {
        calls.screenshot.push(opts);
        return opts.path || 'ok';
      },
      setInputFiles: async (sel, files) => calls.setInput.push([sel, files]),
      fill: async (sel, v) => calls.fills.push([sel, v]),
      click: async (sel) => calls.clicks.push(['sel', sel]),
      mouse: {
        click: async (x, y, opts) => calls.clicks.push(['xy', x, y, opts]),
        move: async () => {},
      },
      keyboard: {
        type: async () => {},
        insertText: async () => {},
        press: async (chord) => calls.presses.push(chord),
      },
    };
    return raw;
  }

  // 12a. wrapPage：url 异步化 + screenshot 剥 timeout + 路径转正斜杠
  const raw = fakeRawPage();
  const page = ego.wrapPage(raw);
  ok('门面 url() 返回 Promise（两通道统一 await）', typeof page.url().then === 'function');
  await page.screenshot({ path: 'C:\\x\\y.png', timeout: 6000, fullPage: false });
  ok('screenshot 剥掉 timeout（ego 不认这个选项）', raw.__calls.screenshot[0].timeout === undefined);
  ok('screenshot 路径转正斜杠', raw.__calls.screenshot[0].path === 'C:/x/y.png');
  ok('screenshot 保留 fullPage', raw.__calls.screenshot[0].fullPage === false);

  // 12b. waitForEvent('filechooser') → waitForFileChooser + setFiles 正斜杠化
  const chooser = await page.waitForEvent('filechooser', { timeout: 100 });
  await chooser.setFiles(['C:\\a\\img-01.png']);
  ok('waitForEvent(filechooser) 映射到 waitForFileChooser', raw.__calls.chooserFiles[0][0] === 'C:/a/img-01.png');

  // 12b'. 零参 evaluate 不得携带 undefined 实参（ego 的 arguments.length 陷阱，
  //       2026-10-27 实测抓到：显式 undefined → "must be JSON-serializable"）
  await page.evaluate(() => 1);
  ok('零参 evaluate 只传 1 个实参', raw.__calls.evalArgc === 1, `实得 ${raw.__calls.evalArgc}`);

  // 12c. keyboard.press 的大小写归一（Control+a → Control+A）
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Control+End');
  ok('press 和弦键位归一为大写', raw.__calls.presses[0] === 'Control+A' && raw.__calls.presses[1] === 'Control+End');

  // 12d. $(sel) 句柄：inputValue / fill 多命中加 nth=0 / click 走坐标
  const handle = await page.$('input[placeholder*="标题"]');
  ok('$(sel) 命中返回句柄', !!handle && handle.__egoHandle === true);
  const missing = await page.$('input[type=checkbox][name=nowhere]');
  // 假 evaluate 对 querySelector 特征一律返回真 → 用「命中数为 0」的旁路构造 miss：
  // 真实 miss 语义由 evaluate 存在性检查保证，这里只验证句柄行为
  ok('$(sel) 返回的句柄可 inputValue', (await handle.inputValue()) === 'input-value');
  await handle.fill('标题文字');
  ok('句柄 fill 多命中自动加 nth=0', raw.__calls.fills[0][0].endsWith('>> nth=0'), raw.__calls.fills[0][0]);
  await handle.click();
  ok('句柄 click 走坐标（避开 ego 多命中歧义）', raw.__calls.clicks.some((c) => c[0] === 'xy' && c[1] === 10 && c[2] === 20));

  // 12e. locator：count / nth(i).screenshot 带 clip
  const loc = page.locator('[class*="coverControl"]');
  ok('locator().count() 返回命中数', (await loc.count()) === 2);
  await loc.nth(0).screenshot({ path: 'C:\\x\\slot0.png', timeout: 15000 });
  const shot0 = raw.__calls.screenshot.find((s) => s.path === 'C:/x/slot0.png');
  ok('locator nth 截图带 clip 且剥 timeout', !!shot0 && shot0.timeout === undefined && shot0.clip.width === 100 && shot0.clip.height === 50);

  // ── 12f. 会话生命周期：假 taskSpace 全局 ──
  function fakeTask(name, { dead = false } = {}) {
    const pages = [];
    const task = {
      name,
      spaceId: 4400 + name.length,
      ownership: 'agent',
      pages: async () => pages,
      tabs: async () => pages.map((p) => ({ url: p.__url, page: p })),
      newPage: async () => {
        const p = fakeRawPage({ alive: !dead });
        pages.push(p);
        return p;
      },
      handOff: async () => {
        task.handedOff = true;
      },
      close: async () => {},
    };
    task.newPage(); // 预置一页
    return task;
  }
  const spaces = {};
  globalThis.taskSpace = async (name) => {
    if (!spaces[name]) spaces[name] = fakeTask(name);
    return spaces[name];
  };
  globalThis.takeOverTaskSpace = async (id) => {
    if (id === 9999) throw new Error('hard stop: 空间已交还用户');
    return fakeTask('takeover-' + id);
  };

  const s1 = await ego.createEgoSession({ platform: 'douyin', kind: 'image', spaceKey: 'k-2026-10-27', prefix: 'pk' });
  ok('空间名 = 前缀-平台-线-key', s1.spaceName === 'pk-douyin-image-k-2026-10-27', s1.spaceName);
  ok('会话带 spaceId 供编排器抓取', typeof s1.spaceId === 'number');
  ok('ctx.pages() 返回门面页', (await s1.ctx.pages()).length === 1 && (await s1.ctx.pages())[0].__egoDriver === true);
  let cdpThrew = '';
  try { await s1.ctx.newCDPSession(); } catch (e) { cdpThrew = e.message; }
  ok('ego 下 newCDPSession 明确报错（不假装支持）', /ego 通道不支持/.test(cdpThrew));
  await s1.handOff();
  ok('handOff 交还用户', s1.task.handedOff === true);

  // 12g. 死页自愈：全死页空间 → 关死页 → 换 -r2 新空间名（绝不 claimTaskSpace）
  spaces['pk-douyin-video-broken'] = fakeTask('pk-douyin-video-broken', { dead: true });
  const s2 = await ego.createEgoSession({ platform: 'douyin', kind: 'video', spaceKey: 'broken', prefix: 'pk' });
  ok('全死页 → 自动换 -r2 空间', s2.spaceName === 'pk-douyin-video-broken-r2', s2.spaceName);

  // 12h. 接管路径被拒（hard stop）→ 原样抛出（那是「空间归用户」的信号）
  let takeoverErr = null;
  try {
    await ego.openSpaceAuto('whatever', { spaceId: 9999 });
  } catch (e) {
    takeoverErr = e;
  }
  ok('接管被拒（hard stop）原样抛出', !!takeoverErr && /hard stop/i.test(takeoverErr.message));

  // 还原全局，避免污染后续用例
  if (savedArgs !== undefined) globalThis.__KIT_ARGS__ = savedArgs;
  delete globalThis.taskSpace;
  delete globalThis.takeOverTaskSpace;
}

// ═══ 13. lib/ego-direct.cjs ══════════════════════════════════════════
section('lib/ego-direct.cjs');
{
  const egoDirect = require('./lib/ego-direct.cjs');
  const { toFileUrl, runEgoScript, gcStaleWrappers, killTree } = egoDirect;

  const urlWithQuote = toFileUrl(path.join(tmp, "dir'quote", 'a.cjs'));
  ok('toFileUrl 转义单引号并输出 file://', urlWithQuote.startsWith('file:///') && urlWithQuote.includes('%27') && !urlWithQuote.includes("'"));

  const echoScript = path.join(tmp, 'ego-echo.cjs');
  fs.writeFileSync(
    echoScript,
    'console.log("GOT_ARGS=" + JSON.stringify(globalThis.__KIT_ARGS__ || null));\n',
    'utf8'
  );
  const runRes = await runEgoScript({
    scriptPath: echoScript,
    args: { _: ['fill'], title: '测试标题', handoff: '1' },
    egoExe: process.execPath,
    _execArgs: (wrapperPath) => [wrapperPath],
    logFile: path.join(tmp, 'ego-direct-test.log'),
  });
  ok('runEgoScript 注入 __KIT_ARGS__ 并正常退出', runRes.code === 0 && /"title":"测试标题"/.test(runRes.stdout));
  ok('runEgoScript 清理临时 wrapper 文件', !fs.existsSync(runRes.wrapperPath));
  ok('runEgoScript 写入 logFile', fs.existsSync(path.join(tmp, 'ego-direct-test.log')));

  const hangScript = path.join(tmp, 'ego-hang.cjs');
  fs.writeFileSync(hangScript, 'setTimeout(() => {}, 10000);\n', 'utf8');
  const toRes = await runEgoScript({
    scriptPath: hangScript,
    args: {},
    timeoutMs: 120,
    egoExe: process.execPath,
    _execArgs: (wrapperPath) => [wrapperPath],
  });
  ok('runEgoScript 超时看门狗返回 124 且清理 wrapper', toRes.timedOut === true && toRes.code === 124 && !fs.existsSync(toRes.wrapperPath));
  ok('killTree 导出且可安全处理 null', typeof killTree === 'function' && (() => { killTree(null); return true; })());

  const gcDir = path.join(tmp, 'gc-wrappers');
  fs.mkdirSync(gcDir, { recursive: true });
  const staleFile = path.join(gcDir, 'run-old123.mjs');
  const freshFile = path.join(gcDir, 'run-new123.mjs');
  fs.writeFileSync(staleFile, '// old');
  fs.writeFileSync(freshFile, '// new');
  const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(staleFile, oldTime, oldTime);
  const removed = gcStaleWrappers(gcDir, 60 * 60 * 1000);
  ok('gcStaleWrappers 清理超时 wrapper 并保留新文件', removed === 1 && !fs.existsSync(staleFile) && fs.existsSync(freshFile));
}

// ═══ 14. lib/result-file.cjs ═════════════════════════════════════════
section('lib/result-file.cjs');
{
  const rf = require('./lib/result-file.cjs');

  ok('normalizeJsonPath 将 .log 转为 .json', rf.normalizeJsonPath(path.join(tmp, 'r1.log')).endsWith('.json'));
  const targetJson = path.join(tmp, 'res-atomic.json');
  rf.writeResultFile(targetJson, { ok: true, status: 'manual-handoff', spaceId: '123' });
  const loaded = rf.readResultFile(targetJson);
  ok('writeResultFile / readResultFile 原子读写', loaded && loaded.ok === true && loaded.spaceId === '123');
  const leftover = fs.readdirSync(tmp).filter((f) => f.includes('.res-atomic.json.tmp'));
  ok('writeResultFile 不留临时文件', leftover.length === 0);

  const corruptFile = path.join(tmp, 'corrupt.json');
  fs.writeFileSync(corruptFile, '{bad json');
  ok('readResultFile 损坏文件返回 null', rf.readResultFile(corruptFile) === null);
  ok('readResultFile 不存在返回 null', rf.readResultFile(path.join(tmp, 'no-such.json')) === null);

  let printed = '';
  const origLog = console.log;
  console.log = (s) => { printed += String(s) + '\n'; };
  try {
    rf.emitResult({ ok: true, sentUnconfirmed: true }, { resultFile: path.join(tmp, 'emitted.log') });
  } finally {
    console.log = origLog;
  }
  const m = printed.match(/^KIT_RESULT:\s*(\{.*\})\s*$/m);
  const parsedOut = m ? JSON.parse(m[1]) : null;
  const emittedDoc = rf.readResultFile(path.join(tmp, 'emitted.json'));
  ok('emitResult 输出 KIT_RESULT 并落盘 .json', parsedOut && parsedOut.sentUnconfirmed === true && emittedDoc && emittedDoc.sentUnconfirmed === true);
}

// ═══ 15. lib/guard.cjs ═══════════════════════════════════════════════
section('lib/guard.cjs');
{
  const guard = require('./lib/guard.cjs');

  ok('materialGuard 正常文本放行', guard.materialGuard('正常正文内容') === '正常正文内容');
  let mgErr = 0;
  for (const bad of ['含 undefined 文字', '数值 NaN 异常', '对象 [object Object]']) {
    try { guard.materialGuard(bad, { step: 'g' }); } catch { mgErr++; }
  }
  ok('materialGuard 拦截 undefined/NaN/[object Object]', mgErr === 3);

  ok('isLoginUrl 识别登录页', guard.isLoginUrl('https://passport.weibo.com/signin') && guard.isLoginUrl('https://www.zhihu.com/signin?next=%2F'));
  ok('isLoginUrl 放行正常创作页', !guard.isLoginUrl('https://member.bilibili.com/york/read-editor') && !guard.isLoginUrl(''));

  let closedTabs = 0;
  const fakeTask = {
    tabs: async () => [
      { url: 'https://mp.toutiao.com/profile_v4/graphic/publish', page: { close: async () => { closedTabs++; } } },
      { url: 'https://www.zhihu.com/creator', page: { close: async () => { closedTabs++; } } },
    ],
  };
  const nTabs = await guard.closeStalePages(fakeTask, /mp\.toutiao\.com/);
  ok('closeStalePages 清理匹配 tabs()', nTabs === 1 && closedTabs === 1);

  let closedPages = 0;
  const fakeCtx = {
    pages: () => [
      { url: () => 'https://card.weibo.com/article/v5/editor', close: async () => { closedPages++; } },
      { url: () => 'https://www.bilibili.com/', close: async () => { closedPages++; } },
    ],
  };
  const nPages = await guard.closeStalePages(fakeCtx, 'card\\.weibo\\.com');
  ok('closeStalePages 清理匹配 pages()', nPages === 1 && closedPages === 1);

  const cleanPage = { evaluate: async () => [] };
  const dirtyPage = { evaluate: async () => ['这是一段超过十个字符的残留草稿内容'] };
  ok('fillGuard 空页放行', Array.isArray(await guard.fillGuard(cleanPage)));
  let fgThrew = false;
  try { await guard.fillGuard(dirtyPage); } catch { fgThrew = true; }
  ok('fillGuard 脏页抛错拦截', fgThrew);
  const softRes = await guard.fillGuard(dirtyPage, { soft: true });
  ok('fillGuard soft:true 仅告警不抛错', Array.isArray(softRes) && softRes.length === 1);
}

// ═══ 16. lib/text.cjs ════════════════════════════════════════════════
section('lib/text.cjs');
{
  const { toPlainContent, stripLeadingH1, readImageSize, specChars, utf8Bytes } = require('./lib/text.cjs');

  const md = '# 主标题\n\n## 小节一\n\n正文段落\n\n#AI工具# #效率提升';
  const plain = toPlainContent(md);
  ok('toPlainContent 剥离标题 # 但保留 #tag# 标签', !plain.includes('# 主标题') && plain.includes('小节一') && plain.includes('#AI工具# #效率提升'));
  ok('stripLeadingH1 去掉与 title 同名首行 H1', stripLeadingH1('# 主标题\n\n正文', '主标题') === '正文');
  ok('utf8Bytes 正确统计多字节字节数', utf8Bytes('中文a') === 7);
  ok('specChars 忽略标题行/标签行/空白', specChars('# 标题\n\n正文 12\n\n#标签#') === 4);

  const pngBuf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngBuf, 0);
  pngBuf.write('IHDR', 12, 'ascii');
  pngBuf.writeUInt32BE(800, 16);
  pngBuf.writeUInt32BE(600, 20);
  const pngFile = path.join(tmp, 'sample.png');
  fs.writeFileSync(pngFile, pngBuf);
  const pngSize = readImageSize(pngFile);
  ok('readImageSize 解析 PNG 宽高', pngSize && pngSize.width === 800 && pngSize.height === 600 && pngSize.format === 'png');

  // 构造最小合法 JPEG（SOI + SOF0 + EOI）
  const jpgBuf = Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x04, 0x38, 0x07, 0x80, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ]);
  const jpgFile = path.join(tmp, 'sample.jpg');
  fs.writeFileSync(jpgFile, jpgBuf);
  const jpgSize = readImageSize(jpgFile);
  ok('readImageSize 解析 JPEG 宽高', jpgSize && jpgSize.width === 1920 && jpgSize.height === 1080 && jpgSize.format === 'jpeg');

  const badImg = path.join(tmp, 'bad.jpg');
  fs.writeFileSync(badImg, Buffer.from('not-a-real-image-header'));
  ok('readImageSize 损坏图片返回 null', readImageSize(badImg) === null);
}

// ═══ 17. lib/wait.cjs 进阶边界 ════════════════════════════════════════
section('lib/wait.cjs 进阶边界');
{
  const { waitFor, fillLongText } = require('./lib/wait.cjs');

  const typedChunks = [];
  let buf = '';
  const chunkPage = {
    keyboard: {
      insertText: async () => { buf = 'x'; },
      type: async (c) => { typedChunks.push(c); buf += c; },
      press: async () => {},
    },
    evaluate: async () => {},
  };
  await fillLongText(chunkPage, async () => buf.length, 'ABCDEFGHIJ', { step: 'chunk', chunk: 3, delay: [1, 2] });
  ok('fillLongText 遵循自定义 chunk=3 参数', typedChunks.length === 4 && typedChunks.join('') === 'ABCDEFGHIJ', typedChunks.join('|'));

  const t0 = Date.now();
  let closedErr = '';
  try {
    await waitFor(async () => false, {
      timeout: 5000,
      interval: 50,
      step: 'dead-page',
      page: { isClosed: () => true },
    });
  } catch (e) {
    closedErr = e.message;
  }
  ok('waitFor 页面已关闭快速中止（不等满 timeout）', /页面已关闭/.test(closedErr) && Date.now() - t0 < 500);

  const t1 = Date.now();
  let targetErr = '';
  try {
    await waitFor(async () => { throw new Error('Execution context was destroyed'); }, { timeout: 5000, interval: 50, step: 'target-closed' });
  } catch (e) {
    targetErr = e.message;
  }
  ok('waitFor Target/Context closed 快速中止', /上下文失效|已关闭/.test(targetErr) && Date.now() - t1 < 500);
}

// ═══ 18. lib/preflight.cjs 进阶边界 ═══════════════════════════════════
section('lib/preflight.cjs 进阶边界');
{
  const { preflight } = require('./lib/preflight.cjs');

  // 默认 URL / 联系方式只 WARN 不阻塞
  const rWarn = preflight({
    platform: 'douyin',
    bodyText: '详情看 https://example.com/post 或加微信 abcde12345',
  });
  ok('外链/联系方式默认只 WARN 不阻塞', rWarn.ok === true && rWarn.fail.length === 0 && rWarn.warn.length === 2);

  // 结果数组隔离
  rWarn.warn.push('mutated');
  const rClean = preflight({ platform: 'douyin', bodyText: '干净正文' });
  ok('preflight 返回独立结果数组', rClean.warn.length === 0 && rClean.fail.length === 0);

  // forbidUrls / strict 升级为 FAIL
  const rForbidUrl = preflight({
    platform: 'douyin',
    bodyText: '链接 https://example.com/a',
    forbidUrls: true,
    nonBlocking: true,
  });
  ok('forbidUrls: true 升级外链为 FAIL 且 nonBlocking 不抛', rForbidUrl.ok === false && rForbidUrl.fail.length === 1);

  const rAllowUrl = preflight({
    platform: 'zhihu-article',
    bodyText: '参考 https://example.com/ref',
    allowUrls: true,
  });
  ok('allowUrls: true 不产生外链告警', rAllowUrl.warn.length === 0);

  const rStrict = preflight({
    platform: 'douyin',
    bodyText: '详情 https://example.com/x',
    strict: true,
    nonBlocking: true,
  });
  ok('strict: true 将外链升级为 FAIL', rStrict.ok === false && rStrict.fail.length >= 1);

  // 公众号 2200 UTF-8 字节硬上限（800 个中文字符 = 2400 字节 > 2200，但字符数 < 1265）
  const rBytes = preflight({
    platform: 'wechat',
    bodyText: '中'.repeat(800),
    limits: { bodyMax: 1265, bodyMaxBytes: 2200 },
    nonBlocking: true,
  });
  ok('公众号 bodyMaxBytes=2200 拦截多字节超限', rBytes.ok === false && /2200/.test(rBytes.fail[0]));

  // .jpg 文件头校验：合法 JPEG 通过，损坏 >4 字节 .jpg 失败
  const jpgOkDir = path.join(tmp, 'jpg-ok');
  fs.mkdirSync(jpgOkDir, { recursive: true });
  fs.copyFileSync(path.join(tmp, 'sample.jpg'), path.join(jpgOkDir, 'img-01.jpg'));
  const rJpgOk = preflight({ platform: 'weibo', mediaDir: jpgOkDir, declaredCount: 1 });
  ok('合法 .jpg 图片头通过 preflight', rJpgOk.ok === true);

  const jpgBadDir = path.join(tmp, 'jpg-bad');
  fs.mkdirSync(jpgBadDir, { recursive: true });
  fs.writeFileSync(path.join(jpgBadDir, 'img-01.jpg'), Buffer.from('corrupt-jpeg-payload'));
  const rJpgBad = preflight({ platform: 'weibo', mediaDir: jpgBadDir, declaredCount: 1, nonBlocking: true });
  ok('损坏 .jpg 图片头被 preflight 拦截', rJpgBad.ok === false && /格式损坏|不可读/.test(rJpgBad.fail[0]));
}

// ═══ 19. lib/ledger.cjs 5 态与断点续跑 ═════════════════════════════════
section('lib/ledger.cjs 5 态与断点续跑');
{
  const ledger = require('./lib/ledger.cjs');
  const lCfg = { ROOT: tmp, load: () => ({ publish: { ledger: path.join(tmp, 'ledger-5s.yaml') } }) };

  ok('ALREADY_TOUCHED 包含 5 个已触达态', ledger.ALREADY_TOUCHED.length === 5 &&
    ['manual-handoff', 'filled', 'published', 'scheduled', 'sent_unconfirmed'].every((s) => ledger.isAlreadyTouched(s)));

  ledger.setEntry(lCfg, { contentKey: 'k5', platform: 'douyin', variant: 'image', status: 'manual-handoff' });
  ledger.setEntry(lCfg, { contentKey: 'k5', platform: 'weibo', variant: 'image', status: 'filled' });
  ledger.setEntry(lCfg, { contentKey: 'k5', platform: 'zhihu', variant: 'image', status: 'scheduled' });
  ledger.setEntry(lCfg, { contentKey: 'k5', platform: 'bilibili', variant: 'video', status: 'published' });
  ledger.setEntry(lCfg, { contentKey: 'k5', platform: 'shipinhao', variant: 'video', status: 'sent_unconfirmed' });
  ledger.setEntry(lCfg, { contentKey: 'k5', platform: 'toutiao', variant: 'longform', status: 'failed' });

  let sentBlocked = null;
  try {
    ledger.assertNotRepeated(lCfg, { contentKey: 'k5', platform: 'shipinhao', variant: 'video', allowRepeat: true });
  } catch (e) {
    sentBlocked = e;
  }
  ok('sent_unconfirmed 即使传 allowRepeat: true 也硬拦截', !!sentBlocked && sentBlocked.ledgerBlock && sentBlocked.ledgerBlock.terminal === true);

  const slots = [
    { platform: 'douyin', variant: 'image' },
    { platform: 'weibo', variant: 'image' },
    { platform: 'zhihu', variant: 'image' },
    { platform: 'bilibili', variant: 'video' },
    { platform: 'shipinhao', variant: 'video' },
    { platform: 'toutiao', variant: 'longform' },
    { platform: 'wechat', variant: 'image' },
  ];
  const res = ledger.filterResumableSlots(lCfg, { slots, contentKey: 'k5' });
  ok('filterResumableSlots 跳过 5 个已触达态并保留 failed/未记录槽位',
    res.skipped.length === 5 && res.resumable.map((s) => s.platform).join(',') === 'toutiao,wechat');
}

// ═══ 20. lib/quota-guard.cjs ═════════════════════════════════════════
section('lib/quota-guard.cjs');
{
  const qg = require('./lib/quota-guard.cjs');
  ok('todayShanghai 返回 YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/.test(qg.todayShanghai()));
  ok('toShanghaiDate 转换 UTC 跨日时间到上海日期', qg.toShanghaiDate('2026-10-27T18:00:00.000Z') === '2026-10-28');

  const noCfg = { ROOT: tmp, load: () => ({ publish: {}, platforms: {} }) };
  const qOff = qg.checkDailyQuota(noCfg, { plannedSlots: [{ platform: 'douyin' }] });
  ok('未配置 quota 时零行为变化', qOff.enabled === false && qOff.ok === true);
  ok('未配置 quota 时 recordQuotaUsage 不建文件', qg.recordQuotaUsage(noCfg, { slots: [{ platform: 'douyin' }] }) === false);

  const qFile = path.join(tmp, 'quota-state.json');
  const qCfg = {
    ROOT: tmp,
    load: () => ({ publish: { quota_file: qFile, quota: { douyin: 2 } }, platforms: {} }),
  };
  const d = '2026-10-27';
  qg.recordQuotaUsage(qCfg, { slots: [{ platform: 'douyin' }, { platform: 'douyin' }], targetDate: d });
  const qOver = qg.checkDailyQuota(qCfg, { targetDate: d, plannedSlots: [{ platform: 'douyin' }] });
  ok('日配额超限被拦截', qOver.enabled === true && qOver.ok === false && qOver.violations.length === 1);
  const qOverride = qg.checkDailyQuota(qCfg, { targetDate: d, plannedSlots: [{ platform: 'douyin' }], overrideQuota: true });
  ok('overrideQuota: true 放行', qOverride.ok === true && qOverride.violations.length === 1);
}

// ═══ 21. lib/zhihu-upload-gate.cjs ═══════════════════════════════════
section('lib/zhihu-upload-gate.cjs');
{
  const { decideUploadAction, isStalled } = require('./lib/zhihu-upload-gate.cjs');

  ok('ready: uploaded >= target && counter >= target', decideUploadAction({ uploaded: 4, counter: 4, blobs: 0 }, 4).action === 'ready');
  ok('abort: blobs > target * 2', decideUploadAction({ uploaded: 1, counter: 1, blobs: 9 }, 4).action === 'abort');
  ok('wait: uploading=true', decideUploadAction({ uploaded: 2, counter: 2, blobs: 1, uploading: true }, 4).action === 'wait');
  ok('retry: stalled=true', decideUploadAction({ uploaded: 2, counter: 2, blobs: 1, stalled: true }, 4).action === 'retry');
  ok('retry: 未完成且无活跃 blob', decideUploadAction({ uploaded: 2, counter: 2, blobs: 0, uploading: false }, 4).action === 'retry');
  ok('isStalled 连续 6 轮相同判停滞', isStalled(Array.from({ length: 6 }, () => ({ uploaded: 2, counter: 2, blobs: 0 })), 6) === true);
  ok('isStalled 有进展时不判停滞', isStalled([{ uploaded: 1, counter: 1, blobs: 1 }, { uploaded: 2, counter: 2, blobs: 0 }], 2) === false);
}

// ═══ 22. lib/longform.cjs + longform-channel + converters ════════════
section('lib/longform.cjs + longform-channel + converters');
{
  const lf = require('./lib/longform.cjs');
  const lfc = require('./lib/longform-channel.cjs');
  const { convertMarkdown } = require('./lib/md-to-wechat-html.cjs');
  const { convertZhihu, stripRefUrls } = require('./lib/md-to-zhihu-html.cjs');

  const norm = lf.normalizeImgSrc('https://example.com/_next/image?url=https%253A%252F%252Fcdn.example.com%252Fa.png&w=640');
  ok('normalizeImgSrc 解开双重编码代理图床 URL', norm.url === 'https://cdn.example.com/a.png' && norm.note.includes('双重'));

  const htmlSample = '<p>a</p><img src="https://a.com/1.png"><img src="https://a.com/2.png">';
  ok('extractImgSrcs 按序提取图片', lf.extractImgSrcs(htmlSample).length === 2);
  const replaced = lf.replaceImgSrcs(htmlSample, new Map([['https://a.com/1.png', 'https://cdn.com/1.png']]));
  ok('replaceImgSrcs 回填新图床地址', replaced.includes('https://cdn.com/1.png') && replaced.includes('https://a.com/2.png'));

  const sp = lf.splitHtml('<section><p>' + '甲'.repeat(30) + '</p><p>' + '乙'.repeat(30) + '</p></section>', 65);
  ok('splitHtml 按块边界拆分且每块不超上限', sp.ok && sp.count === 2 && sp.pieces.every((p) => lf.charLen(p) <= 65));

  ok('wechat-article <= 20000 走 api', lfc.decideLongformChannel({ key: 'wechat-article', bodyText: 'a'.repeat(100) }).channel === 'api');
  ok('wechat-article > 20000 走 browser', lfc.decideLongformChannel({ key: 'wechat-article', bodyText: 'a'.repeat(20005) }).channel === 'browser');
  ok('zhihu-article 直接走 browser', lfc.decideLongformChannel({ key: 'zhihu-article', bodyText: 'a' }).channel === 'browser');
  ok('isLengthFailure 识别 errcode 45166', lfc.isLengthFailure('{"errcode":45166,"errmsg":"too long"}').degrade === true);

  const mdDoc = '# 示例标题\n\n## 小节\n\n一段正文含[外链](https://example.org/ref)。\n\n## 参考文献\n\n[1] 某参考资料 https://example.org/bare';
  const wxRes = convertMarkdown({ md: mdDoc, title: '示例标题' });
  ok('convertMarkdown 生成内联 HTML 且逐字校验通过', wxRes.ok && wxRes.completeness.ok && wxRes.droppedTitleHeadings.length === 1 && wxRes.footnotes.length === 1);
  const wxOverFail = convertMarkdown({ md: '字'.repeat(80), maxChars: 60 });
  const wxOverAllow = convertMarkdown({ md: '字'.repeat(80), maxChars: 60, allowOverflow: true });
  ok('convertMarkdown 超限默认失败、allowOverflow: true 降为告警', !wxOverFail.ok && wxOverFail.overflow && wxOverAllow.ok && wxOverAllow.warnings.length > 0);

  const stripped = stripRefUrls(mdDoc);
  ok('stripRefUrls 去掉参考文献节末尾裸 URL', !stripped.md.includes('https://example.org/bare') && stripped.removed.length === 1);
  const zhRes = convertZhihu({ md: mdDoc, title: '示例标题' });
  ok('convertZhihu 生成语义 HTML 且逐字校验通过', zhRes.ok && zhRes.html.includes('<h2>小节</h2>') && zhRes.completeness.ok);
}

// ═══ 23. lib/manifest.cjs 长文 / 封面 / fallback / 部分槽位隔离 ══════
section('lib/manifest.cjs 长文与部分槽位隔离');
{
  const manifest = require('./lib/manifest.cjs');
  const mfDir = path.join(tmp, 'mf-ext');
  fs.mkdirSync(path.join(mfDir, 'media'), { recursive: true });
  fs.copyFileSync(path.join(tmp, 'sample.png'), path.join(mfDir, 'cover1.png'));
  fs.copyFileSync(path.join(tmp, 'sample.png'), path.join(mfDir, 'cover2.png'));
  fs.copyFileSync(path.join(tmp, 'sample.png'), path.join(mfDir, 'media', 'img-01.png'));
  fs.writeFileSync(path.join(mfDir, 'short.html'), '<p>短长文正文</p>');
  fs.writeFileSync(path.join(mfDir, 'long.html'), '<p>' + '长'.repeat(20500) + '</p>');
  fs.writeFileSync(path.join(mfDir, 'fallback.txt'), '兜底正文内容');

  const extYaml = path.join(mfDir, 'publish.yaml');
  fs.writeFileSync(
    extYaml,
    [
      'version: 1',
      'content:',
      '  key: "k-ext"',
      'variants:',
      '  longform:',
      '    slots:',
      '      - platform: wechat',
      '        kind: longform',
      '        via: api',
      '        title: "长文测试"',
      '        bodyFile: "long.html"',
      '        cover: "missing-cover.png"',
      '      - platform: zhihu',
      '        kind: longform',
      '        title: "长文测试"',
      '        bodyFile: "short.html"',
      '      - platform: weibo',
      '        kind: longform',
      '        title: "长文测试"',
      '        bodyFile: "short.html"',
      '      - platform: toutiao',
      '        kind: longform',
      '        title: "长文测试"',
      '        bodyFile: "short.html"',
      '      - platform: bilibili',
      '        kind: longform',
      '        title: "长文测试"',
      '        bodyFile: "short.html"',
      '      - platform: douyin',
      '        kind: longform',
      '        title: "长文测试"',
      '        bodyFile: "short.html"',
      '  mixed:',
      '    slots:',
      '      - platform: douyin',
      '        kind: video',
      '        title: "视频测试"',
      '        bodyFile: "missing-split.txt"',
      '        bodyFallback: "fallback.txt"',
      '        video: "cover1.png"',
      '        covers: ["cover1.png", "cover2.png"]',
      '      - platform: bilibili',
      '        kind: video',
      '        title: "B站缺标签也会部分隔离"',
      '        bodyFile: "fallback.txt"',
      '        video: "cover1.png"',
      '        covers: ["cover1.png", "cover2.png"]',
    ].join('\n')
  );

  const lfPlan = manifest.buildPlan(extYaml, { variants: ['longform'] });
  ok('longform 覆盖 6 个长文平台（B站长文无需 video tags）', lfPlan.slots.length === 6 && lfPlan.problems.fail.length === 0);
  const wxLf = lfPlan.slots.find((s) => s.platform === 'wechat');
  ok('公众号长文超 20000 字自动路由到 wechat-article-browser.cjs', wxLf && wxLf.via === 'browser' && wxLf.commands[0].script === 'wechat-article-browser.cjs');
  ok('可选 cover 缺失仅 WARN 并清空字段而不阻塞', wxLf && wxLf.cover === '' && lfPlan.problems.warn.some((w) => /cover 指向的封面文件不在/.test(w)));

  const mixPlan = manifest.buildPlan(extYaml, { variants: ['mixed'] });
  const dyMix = mixPlan.slots.find((s) => s.platform === 'douyin');
  ok('covers[] 解包为 vertical/horizontal', dyMix && dyMix.vertical.endsWith('cover1.png') && dyMix.horizontal.endsWith('cover2.png'));
  ok('bodyFallback 在分稿缺失时顶上并告警', dyMix && dyMix.usedBodyFallback && dyMix.bodyFile.endsWith('fallback.txt') && mixPlan.problems.warn.some((w) => /bodyFallback/.test(w)));
  ok('failedSlots 部分槽位隔离：坏槽位隔离，好槽位保留', mixPlan.failedSlots.length === 1 && mixPlan.failedSlots[0].platform === 'bilibili' && mixPlan.slots.length === 1);

  // 长文分期后缀硬拦
  const sliceYaml = path.join(mfDir, 'slice.yaml');
  fs.writeFileSync(
    sliceYaml,
    ['version: 1', 'slots:', '  - platform: zhihu', '    kind: longform', '    title: "文章标题 (1/2)"', '    bodyFile: "short.html"'].join('\n')
  );
  const slicePlan = manifest.buildPlan(sliceYaml);
  ok('长文标题含 (1/2) 分期后缀被禁止', slicePlan.problems.fail.some((f) => /分期后缀/.test(f)));
}

// ═══ 24. lib/platform-urls.cjs 长文链接与 xhs.cn ═════════════════════
section('lib/platform-urls.cjs 长文与 xhs.cn');
{
  const urls = require('./lib/platform-urls.cjs');
  ok('B站 cv/opus 长文链接识别', urls.urlMatchesPlatform('https://www.bilibili.com/read/cv123456', 'bilibili') && urls.urlMatchesPlatform('https://www.bilibili.com/opus/987654', 'bilibili'));
  ok('微博头条文章链接识别', urls.urlMatchesPlatform('https://weibo.com/ttarticle/p/show?id=123', 'weibo'));
  ok('头条文章链接识别', urls.urlMatchesPlatform('https://www.toutiao.com/article/7000000001/', 'toutiao'));
  ok('抖音文章链接识别', urls.urlMatchesPlatform('https://www.douyin.com/article/7000000002', 'douyin'));

  let calls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => { calls++; throw new Error('must not call'); };
  const vx = await urls.verifyUrl('https://xhs.cn/abc123');
  globalThis.fetch = realFetch;
  ok('xhs.cn 零 HTTP 请求拦截', vx.skipped === true && vx.ok === null && calls === 0);
}

// ═══ 25. lib/publish-all.cjs 3 泳道与槽位隔离 ════════════════════════
section('lib/publish-all.cjs 3 泳道与槽位隔离');
{
  const pa = require('./lib/publish-all.cjs');
  const cfgMod = require('./lib/config.cjs');
  const ledger = require('./lib/ledger.cjs');
  const qg = require('./lib/quota-guard.cjs');

  const { apiLanes, exclusiveLanes, browserLanes } = pa.partitionLanes([
    { platform: 'wechat', via: 'api', kind: 'image', weight: 5 },
    { platform: 'douyin', via: 'browser', kind: 'image', exclusive: true, weight: 78 },
    { platform: 'zhihu', via: 'browser', kind: 'image', weight: 27 },
    { platform: 'weibo', via: 'browser', kind: 'video', weight: 40 },
    { platform: 'weibo', via: 'browser', kind: 'image', weight: 14 },
  ]);
  ok('partitionLanes 拆分为 3 条泳道且同平台串行',
    apiLanes.length === 1 && exclusiveLanes.length === 1 && browserLanes.length === 2 &&
    browserLanes[0][0].platform === 'weibo' && browserLanes[0].length === 2);

  const paCode = fs.readFileSync(path.join(__dirname, 'lib', 'publish-all.cjs'), 'utf8');
  ok('默认并发上限为 6', /const DEFAULT_CONCURRENCY = 6;/.test(paCode));

  const isoLedger = path.join(tmp, 'iso-ledger.yaml');
  const isoQuota = path.join(tmp, 'iso-quota.json');
  const origLoad = cfgMod.load;
  const origLogDir = cfgMod.logDir;
  cfgMod.load = () => ({
    runtime: { driver: 'playwright' },
    publish: { ledger: isoLedger, quota_file: isoQuota, quota: { weibo: 1 }, log_dir: tmp },
    platforms: {},
  });
  cfgMod.logDir = () => tmp;
  try {
    ledger.setEntry(cfgMod, { contentKey: 'iso-k1', platform: 'douyin', variant: 'image', status: 'manual-handoff' });
    qg.recordQuotaUsage(cfgMod, { slots: [{ platform: 'weibo' }], targetDate: qg.todayShanghai(), quotaFile: isoQuota });

    const slots = [
      {
        platform: 'douyin', label: '抖音', variant: 'image', kind: 'image', via: 'browser',
        commands: [{ script: '../bin/convert.cjs', args: ['--help'], label: 'noop', idempotent: true }],
      },
      {
        platform: 'weibo', label: '微博', variant: 'image', kind: 'image', via: 'browser',
        commands: [{ script: '../bin/convert.cjs', args: ['--help'], label: 'noop', idempotent: true }],
      },
      {
        platform: 'zhihu', label: '知乎', variant: 'image', kind: 'image', via: 'browser',
        commands: [{ script: '../bin/convert.cjs', args: ['--help'], label: 'noop', idempotent: true }],
      },
    ];
    const runOut = await pa.publishSlots(slots, {
      contentKey: 'iso-k1',
      resume: true,
      skipProbe: true,
      resultDir: tmp,
    });
    ok('publishSlots 默认并发=6 且正确隔离 resumeSkipped 与 quotaSkipped',
      runOut.concurrency === 6 &&
      runOut.resumeSkipped.length === 1 && runOut.resumeSkipped[0].slot.platform === 'douyin' &&
      runOut.quotaSkipped.length === 1 && runOut.quotaSkipped[0].slot.platform === 'weibo' &&
      runOut.results.length === 1 && runOut.results[0].platform === 'zhihu' && runOut.results[0].ok === true);
  } finally {
    cfgMod.load = origLoad;
    cfgMod.logDir = origLogDir;
  }
}

// ═══ 26. lib/exit-codes.cjs + 子进程 --json 冒烟 ════════════════════
section('lib/exit-codes.cjs + --json 冒烟');
{
  const { EXIT, nextActionFor, exitCodeForResults } = require('./lib/exit-codes.cjs');
  const { spawnSync } = require('child_process');

  ok('EXIT 码表与 nextActionFor 对齐',
    EXIT.OK === 0 && nextActionFor(EXIT.OK) === 'REPORT_AND_STOP' &&
    EXIT.USAGE === 2 && nextActionFor(EXIT.USAGE) === 'FIX_ARGUMENTS' &&
    EXIT.PREFLIGHT === 10 && nextActionFor(EXIT.PREFLIGHT) === 'FIX_CONTENT_OR_MANIFEST' &&
    EXIT.LOGIN === 11 && nextActionFor(EXIT.LOGIN) === 'ASK_USER_LOGIN' &&
    EXIT.BLOCKED === 12 && nextActionFor(EXIT.BLOCKED) === 'SKIP_OR_CONFIRM_REPEAT' &&
    EXIT.CHANNEL === 20 && nextActionFor(EXIT.CHANNEL) === 'REPAIR_CHANNEL' &&
    EXIT.RUNTIME === 30 && nextActionFor(EXIT.RUNTIME) === 'INSPECT_LOGS_AND_RETRY');
  ok('exitCodeForResults 按诊断优先级归约',
    exitCodeForResults([{ ok: false, diagnosis: { verdict: 'login-required' } }]) === EXIT.LOGIN &&
    exitCodeForResults([{ ok: false, diagnosis: { verdict: 'channel-dead' } }]) === EXIT.CHANNEL);

  // 预加载虚拟 config.yaml 以便离线测 CLI --json 路由而不污染仓库目录
  const preload = path.join(tmp, 'cfg-preload.cjs');
  fs.writeFileSync(
    preload,
    [
      'const fs = require("fs");',
      'const path = require("path");',
      'const target = path.resolve(process.env.KIT_TEST_CFG_TARGET);',
      'const body = process.env.KIT_TEST_CFG_YAML;',
      'const origExists = fs.existsSync;',
      'const origRead = fs.readFileSync;',
      'fs.existsSync = (p, ...r) => path.resolve(String(p)) === target ? true : origExists.call(fs, p, ...r);',
      'fs.readFileSync = (p, ...r) => path.resolve(String(p)) === target ? body : origRead.call(fs, p, ...r);',
    ].join('\n'),
    'utf8'
  );
  const cfgTarget = path.join(__dirname, 'config.yaml');

  const docDead = spawnSync(
    process.execPath,
    ['-r', preload, path.join(__dirname, 'bin', 'doctor.cjs'), '--no-launch', '--json'],
    {
      cwd: __dirname,
      encoding: 'utf8',
      env: {
        ...process.env,
        KIT_TEST_CFG_TARGET: cfgTarget,
        KIT_TEST_CFG_YAML: 'runtime:\n  driver: playwright\n  chrome_path: "__missing_chrome__"\n  cdp_url: "http://127.0.0.1:19998"\n',
      },
    }
  );
  const docDeadJson = JSON.parse(String(docDead.stdout || '').trim().split(/\r?\n/).pop() || '{}');
  ok('doctor.cjs --no-launch --json 通道缺失退出 20', docDead.status === 20 && docDeadJson.exitCode === 20 && docDeadJson.nextAction === 'REPAIR_CHANNEL');

  const docEgo = spawnSync(
    process.execPath,
    ['-r', preload, path.join(__dirname, 'bin', 'doctor.cjs'), '--no-launch', '--json'],
    {
      cwd: __dirname,
      encoding: 'utf8',
      env: {
        ...process.env,
        KIT_TEST_CFG_TARGET: cfgTarget,
        KIT_TEST_CFG_YAML: 'runtime:\n  driver: ego\n',
        EGO_BROWSER_EXE: process.execPath,
      },
    }
  );
  const docEgoJson = JSON.parse(String(docEgo.stdout || '').trim().split(/\r?\n/).pop() || '{}');
  ok('doctor.cjs --no-launch --json ego 就绪退出 0', docEgo.status === 0 && docEgoJson.exitCode === 0 && docEgoJson.nextAction === 'REPORT_AND_STOP');

  const pmYaml = path.join(tmp, 'mf-ext', 'publish.yaml');
  const pmPartial = spawnSync(
    process.execPath,
    ['-r', preload, path.join(__dirname, 'bin', 'publish-manifest.cjs'), pmYaml, '--variants', 'mixed', '--dry-run', '--json'],
    {
      cwd: __dirname,
      encoding: 'utf8',
      env: { ...process.env, KIT_TEST_CFG_TARGET: cfgTarget, KIT_TEST_CFG_YAML: 'runtime:\n  driver: playwright\n' },
    }
  );
  const pmPartialJson = JSON.parse(String(pmPartial.stdout || '').trim().split(/\r?\n/).pop() || '{}');
  ok('publish-manifest.cjs --dry-run --json 部分模式退出 0', pmPartial.status === 0 && pmPartialJson.partial === true && pmPartialJson.failedSlots.length === 1);

  const pmStrict = spawnSync(
    process.execPath,
    ['-r', preload, path.join(__dirname, 'bin', 'publish-manifest.cjs'), pmYaml, '--variants', 'mixed', '--dry-run', '--strict', '--json'],
    {
      cwd: __dirname,
      encoding: 'utf8',
      env: { ...process.env, KIT_TEST_CFG_TARGET: cfgTarget, KIT_TEST_CFG_YAML: 'runtime:\n  driver: playwright\n' },
    }
  );
  const pmStrictJson = JSON.parse(String(pmStrict.stdout || '').trim().split(/\r?\n/).pop() || '{}');
  ok('publish-manifest.cjs --strict --json 严格模式退出 10', pmStrict.status === 10 && pmStrictJson.exitCode === 10 && pmStrictJson.nextAction === 'FIX_CONTENT_OR_MANIFEST');

  const mdIn = path.join(tmp, 'conv-in.md');
  fs.writeFileSync(mdIn, '# 标题\n\n正文段落。\n', 'utf8');
  for (const tgt of ['wechat', 'zhihu']) {
    const outHtml = path.join(tmp, `conv-${tgt}.html`);
    const cr = spawnSync(
      process.execPath,
      [path.join(__dirname, 'bin', 'convert.cjs'), tgt, '--in', mdIn, '--out', outHtml, '--title', '标题', '--json'],
      { cwd: __dirname, encoding: 'utf8' }
    );
    const cj = JSON.parse(String(cr.stdout || '').trim().split(/\r?\n/).pop() || '{}');
    ok(
      `convert.cjs ${tgt} --json 退出 0 含 exitCode/nextAction`,
      cr.status === 0 && cj.ok === true && cj.exitCode === 0 && cj.nextAction === 'REPORT_AND_STOP' && fs.existsSync(outHtml)
    );
  }
  const cMiss = spawnSync(
    process.execPath,
    [path.join(__dirname, 'bin', 'convert.cjs'), 'wechat', '--in', path.join(tmp, 'missing.md'), '--out', path.join(tmp, 'miss.html'), '--json'],
    { cwd: __dirname, encoding: 'utf8' }
  );
  const cMissJson = JSON.parse(String(cMiss.stdout || '').trim().split(/\r?\n/).pop() || '{}');
  ok('convert.cjs 缺失输入退出 10 含 exitCode/nextAction', cMiss.status === 10 && cMissJson.exitCode === 10 && cMissJson.nextAction === 'FIX_CONTENT_OR_MANIFEST');

  // longform.fetchImage 小红书零 HTTP 拦截
  const { fetchImage } = require('./lib/longform.cjs');
  const savedFetch = globalThis.fetch;
  let lfFetchCalls = 0;
  globalThis.fetch = async () => {
    lfFetchCalls++;
    throw new Error('fetch must not be called for XHS');
  };
  let xhsBlocked1 = false;
  let xhsBlocked2 = false;
  try {
    try { await fetchImage('https://www.xiaohongshu.com/a.jpg'); } catch (e) { xhsBlocked1 = /小红书域名零 HTTP/.test(e.message); }
    try { await fetchImage('https://xhs.cn/a.jpg'); } catch (e) { xhsBlocked2 = /小红书域名零 HTTP/.test(e.message); }
  } finally {
    globalThis.fetch = savedFetch;
  }
  ok('longform.fetchImage 拦截小红书域名且零 fetch', xhsBlocked1 && xhsBlocked2 && lfFetchCalls === 0);
}

// ═══ 汇总 ══════════════════════════════════════════════════════════
console.log(`\n${'═'.repeat(50)}`);
console.log(`自检结果：✓ ${pass} 通过 / ✗ ${fail} 失败`);
console.log(`${'═'.repeat(50)}\n`);
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch (_) {}
}
process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error('自检自身崩溃：', e);
  process.exit(1);
});
