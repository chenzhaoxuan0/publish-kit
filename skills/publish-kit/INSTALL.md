# 安装 publish-kit skill（v2.6.0）

本 skill 的事实源在仓库 `skills/publish-kit/`。

## 一行命令安装

```bash
git clone https://github.com/chenzhaoxuan0/publish-kit.git
cd publish-kit
# 仅默认 EgoLite / 官方 API 通道：
npm ci --omit=optional --ignore-scripts
# 启用可选 Chrome review 通道（需 Node.js 20+ 与标准位置正式版 Google Chrome，无需下载 Chromium）：
npm ci --include=optional --ignore-scripts

node bin/publish-kit.mjs install-skill                  # ~/.agents/skills/publish-kit
node bin/publish-kit.mjs install-skill --agent claude   # ~/.claude/skills/publish-kit
node bin/publish-kit.mjs install-skill --agent codex    # ~/.codex/skills/publish-kit
node bin/publish-kit.mjs install-skill --agent cursor   # ~/.cursor/skills/publish-kit
node bin/publish-kit.mjs install-skill --agent all      # all four presets
node bin/publish-kit.mjs install-skill --dir <custom>   # custom path
```

也可通过本地 `npm pack` 生成安装包（tarball）并以 npm 包形式安装（提供 `publish-kit` bin）。

## 验证安装

```bash
node bin/publish-kit.mjs --version --json
node bin/publish-kit.mjs doctor --json
node bin/publish-kit.mjs schema list --json
npm test
npm run check:matrix
npm run check:readme
npm run check:secrets
```

## 目录布局

- `bin/`：`publish-kit.mjs`、`install-skill.mjs`、`ego-run.ps1`、`ego-window-restore.ps1`
- `core/`、`core/lib/`：编排、校验、编译、`init-publish.mjs`、`scaffold-target.mjs`、能力矩阵与脱敏扫描器
- `lib/`：运行时、配置（`defaultUserDataDir()`）、`clickVerified`、`form-controls`、`slot-report`
- `platforms/`：21 个 ESM 平台驱动（含 `youtube-video.mjs`、`x-post-browser.mjs`、`x-post.mjs`）
- `schemas/`：`publish.v1/v2.schema.json`、`assets.v1.schema.json`、`planned-targets.json`、22 份 `schemas/targets/*.json`
- `docs/`：`capability-matrix.md`、`publish.example.json`
- `tests/`：跨平台 Node 18/20/22 离线测试套件
