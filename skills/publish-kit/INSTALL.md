# 安装 publish-kit skill（v2.0.0）

本 skill 的事实源在仓库 `skills/publish-kit/`。

## 一行命令安装

```bash
git clone https://github.com/chenzhaoxuan0/publish-kit.git
cd publish-kit
npm ci

node bin/publish-kit.mjs install-skill                  # ~/.agents/skills/publish-kit
node bin/publish-kit.mjs install-skill --target claude  # ~/.claude/skills/publish-kit
node bin/publish-kit.mjs install-skill --target codex   # ~/.codex/skills/publish-kit
node bin/publish-kit.mjs install-skill --target all
```

## 验证安装

```bash
node bin/publish-kit.mjs --version --json
node bin/publish-kit.mjs doctor --json
node bin/publish-kit.mjs schema list --json
npm test
npm run check:matrix
npm run check:secrets
```

## 目录布局

- `bin/`：`publish-kit.mjs`、`install-skill.mjs`、`ego-run.ps1`、`ego-window-restore.ps1`
- `core/`、`core/lib/`：编排、校验、编译、能力矩阵与脱敏扫描器
- `lib/`：运行时、配置（`defaultUserDataDir()`）、`clickVerified`、`form-controls`、`slot-report`
- `platforms/`：18 个 ESM 平台驱动
- `schemas/`：`publish.v1/v2.schema.json`、`assets.v1.schema.json`、`planned-targets.json`、20 份 `schemas/targets/*.json`
- `docs/`：`capability-matrix.md`、`publish.example.json`
- `tests/`：跨平台 Node 18/20/22 离线测试套件
