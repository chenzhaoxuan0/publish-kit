// tests/config-userdir-fallback.test.mjs — 2026-12-30 config.yaml 用户目录回退 offline regression
// 根因：config.yaml 被 gitignore（凭据绝不进 git 仓），ego 侧 resolveConfigPath 只认
// SKILL_DIR/config.yaml → youtube.video CREDENTIALS_REQUIRED（001-birthday-V2 实证）。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

globalThis.__OP_NO_AUTORUN = true;
const cfg = await import('../lib/config.mjs');
delete globalThis.__OP_NO_AUTORUN;

test('pickDefaultConfigPath: repo missing + user present → user dir', () => {
  const exists = (p) => p === 'C:/user/config.yaml';
  assert.equal(
    cfg.pickDefaultConfigPath({ repoPath: 'C:/repo/config.yaml', userPath: 'C:/user/config.yaml', exists }),
    'C:/user/config.yaml'
  );
});

test('pickDefaultConfigPath: repo present → repo wins (even if user config exists)', () => {
  const exists = () => true;
  assert.equal(
    cfg.pickDefaultConfigPath({ repoPath: 'C:/repo/config.yaml', userPath: 'C:/user/config.yaml', exists }),
    'C:/repo/config.yaml'
  );
});

test('pickDefaultConfigPath: both missing → repo path (load() error message points there)', () => {
  const exists = () => false;
  assert.equal(
    cfg.pickDefaultConfigPath({ repoPath: 'C:/repo/config.yaml', userPath: 'C:/user/config.yaml', exists }),
    'C:/repo/config.yaml'
  );
});

test('hint(): user-dir credential fallback only when NO explicit config source; never leaks business fields', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-fallback-home-'));
  const tmpActive = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-fallback-active-'));
  const prevHome = process.env.PUBLISH_KIT_HOME;
  const prevCfg = process.env.OP_CONFIG_PATH;
  const prevPkCfg = process.env.PUBLISH_KIT_CONFIG;
  const prevStateless = process.env.OP_STATELESS;
  try {
    fs.writeFileSync(
      path.join(tmpHome, 'config.yaml'),
      ['platforms:', '  acme:', '    refresh_token: tok_test_123', '    title: SHOULD_NOT_LEAK', ''].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpActive, 'config.yaml'),
      ['platforms:', '  beta:', '    refresh_token: beta_direct', ''].join('\n'),
      'utf8'
    );
    // ── 无显式 config 来源：默认解析允许用户目录凭据兜底 ──
    process.env.PUBLISH_KIT_HOME = tmpHome;
    delete process.env.OP_CONFIG_PATH;
    delete process.env.PUBLISH_KIT_CONFIG;
    delete process.env.OP_STATELESS;
    cfg.reload();
    assert.equal(cfg.hint('acme', 'refresh_token'), 'tok_test_123');
    // bool() 永不兜底（enabled 不属凭据字段）
    assert.equal(cfg.bool('acme', 'enabled'), false);
    // 业务字段隔离属 ego 仓布局语义（repo config 为激活文档），由 operation 侧套件覆盖；
    // kit 布局里用户目录即激活文档，无法在本套件断言。

    // ── 显式 config 来源（评测镜像/CI）：该份 config 即唯一权威，绝不偷读本机凭据 ──
    process.env.OP_CONFIG_PATH = path.join(tmpActive, 'config.yaml');
    cfg.reload();
    assert.equal(cfg.hint('beta', 'refresh_token'), 'beta_direct');
    assert.equal(cfg.hint('acme', 'refresh_token'), '');

    // ── stateless 隔离模式：激活文档缺值时也不得回退用户目录 ──
    //（kit 布局里激活文档=tmpHome 自带 acme；stateless 显式放行凭据键直接读激活文档，
    //  所以这里换激活文档没有的 beta 来验证「缺值不兜底」）
    delete process.env.OP_CONFIG_PATH;
    process.env.OP_STATELESS = '1';
    cfg.reload();
    assert.equal(cfg.hint('beta', 'refresh_token'), '');
  } finally {
    if (prevHome === undefined) delete process.env.PUBLISH_KIT_HOME;
    else process.env.PUBLISH_KIT_HOME = prevHome;
    if (prevCfg === undefined) delete process.env.OP_CONFIG_PATH;
    else process.env.OP_CONFIG_PATH = prevCfg;
    if (prevPkCfg === undefined) delete process.env.PUBLISH_KIT_CONFIG;
    else process.env.PUBLISH_KIT_CONFIG = prevPkCfg;
    if (prevStateless === undefined) delete process.env.OP_STATELESS;
    else process.env.OP_STATELESS = prevStateless;
    cfg.reload();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpActive, { recursive: true, force: true });
  }
});
