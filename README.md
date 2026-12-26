# publish-kit

[![Version](https://img.shields.io/badge/version-2.1.0-blue.svg)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](package.json)
[![Targets](https://img.shields.io/badge/targets-17%20auto%20%2B%203%20manual-orange.svg)](docs/capability-matrix.md)
[![CI](https://github.com/chenzhaoxuan0/publish-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/chenzhaoxuan0/publish-kit/actions/workflows/ci.yml)

**Local-First、Stateless、Agent-Native** 的纯 ESM 多平台图文 / 视频 / 长文自动填单工具集。  
用**单份 `publish.json` v2** 把标题、内联正文（或文件）、图集、视频与封面自动填进各平台创作页，**统一停在「发布」按钮前交由你本人点击**（绝不自动发布、不托管 Cookie、无 `config.yaml` 即可直跑）。

---

## 为什么做 publish-kit v2.1.0

| 维度 | v1 (CJS + YAML 清单) | **v2.1.0 (ESM + 单文件 `publish.json` v2)** |
|---|---|---|
| **输入形态** | `manifest.yaml` + 多文件 + 必填 `config.yaml` | **单份 `publish.json` v2**（`assets.json` 可选、支持内联 `fields.body`、`--stateless` 默认开） |
| **目标覆盖** | 15 自动 + 1 人工 | **20 活跃 + 0 待建（17 自动 + 3 小红书人工）**，**67.3%（144/214）自动化覆盖率，`❓=0 / 275` 控件** |
| **新目标扩展** | 手动复制三文件 | **内置 `publish-kit scaffold-target <platform>.<format>`**（自动生成 schema + driver + test） |
| **依赖体积** | 含 `patchright` 重依赖 | **仅 `yaml` 一个运行时依赖**（纯 ESM，零浏览器下载） |
| **安全基座** | 基础校验 | **`clickVerified` + 共享 cancel-only `verifySchedule` + `slot-report` + 自安全脱敏扫描门禁** |
| **隐私隔离** | 配置与缓存位于仓库内 | **`defaultUserDataDir()` 外部隔离**（Windows `%LOCALAPPDATA%\publish-kit` / POSIX `~/.config/publish-kit`） |

### 真机回归里程碑
- `--group r17` **6/6 PASS** · `--group r18` **3/3 PASS** · `--group r19` **3/4 PASS**（`r19-02` 29/29、`r19-03` 22/22、`r19-04` 25/25；`r19-01` 21/24）。

---

## 20 SSOT Targets（17 自动 + 3 小红书人工）

完整控件与覆盖率表见自动生成的 [`docs/capability-matrix.md`](docs/capability-matrix.md)（由 `npm run check:matrix` 守卫零漂移）。

- **视频（6 自动）**：`douyin.video` · `bilibili.video` · `zhihu.video` · `weibo.video` · `toutiao.video` · `shipinhao.video`
- **图文（5 自动）**：`douyin.image` · `weibo.post` · `zhihu.pin` · `toutiao.post` · `wechat.newspic`（官方草稿箱 API）
- **长文（6 自动）**：`wechat.article`（API ≤2 万字 / 超限转网页） · `zhihu.article` · `weibo.article` · `toutiao.article` · `bilibili.article` · `douyin.article`
- **人工（3 仅备料）**：`xiaohongshu.note` · `xiaohongshu.card_pack` · `xiaohongshu.video`（**零自动化、零 HTTP 请求**）

---

## 3 分钟快速开始

```bash
git clone https://github.com/chenzhaoxuan0/publish-kit.git
cd publish-kit
npm ci

# 1. 查看 20 个 SSOT 目标与环境状态（无需 config.yaml）
node bin/publish-kit.mjs schema list
node bin/publish-kit.mjs doctor --json

# 2. 校验与无状态预演单文件 publish.json v2
node bin/publish-kit.mjs validate docs/publish.example.json --json
node bin/publish-kit.mjs submit docs/publish.example.json --dry-run --json

# 3. 离线测试 + 能力矩阵漂移检查 + 脱敏扫描门禁
npm test
npm run check:matrix
npm run check:secrets
```

### 配合 AI Agent 使用

仓库内置 [`skills/publish-kit/SKILL.md`](skills/publish-kit/SKILL.md)，支持一键安装：

```bash
node bin/publish-kit.mjs install-skill                  # ~/.agents/skills/publish-kit
node bin/publish-kit.mjs install-skill --target claude  # ~/.claude/skills/publish-kit
node bin/publish-kit.mjs install-skill --target all
```

安装说明见 [`skills/publish-kit/INSTALL.md`](skills/publish-kit/INSTALL.md)，Agent 完整规范见 [`AGENTS.md`](AGENTS.md)。

---

## 核心安全红线

1. **绝不点击「发布 / 提交 / 群发 / 定时确认」**：浏览器停在发布按钮前交人点；公众号只推草稿箱。
2. **绝不自动登录 / 过验证码 / 2FA**：登录失效立即回报 `LOGIN_REQUIRED`。
3. **未填字段严格跳过（skip-unset）**：无状态模式下禁用隐式 `ai_generated` / `hide_location` 默认勾选。
4. **小红书永久零自动化且零 HTTP**：仅 `manual-handoff` 备料。
5. **脱敏硬门禁**：`npm run check:secrets` 拦截 PII、凭据、公网 IPv4、本机用户路径与内部目录引用。

---

## 目录结构

- `bin/`：`publish-kit.mjs` CLI、`install-skill.mjs`、Windows PowerShell 辅助脚本
- `core/` 与 `core/lib/`：编排、校验、编译、能力矩阵生成与脱敏扫描器（`secret-scanner.mjs`）
- `lib/`：运行时底座、`config.mjs`、`click.mjs`、`form-controls.mjs`、`slot-report.mjs`、`wechat-api.mjs` 等
- `platforms/`：18 个 ESM 平台驱动
- `schemas/`：`publish.v1/v2.schema.json`、`assets.v1.schema.json`、`planned-targets.json` 与 20 份 `schemas/targets/*.json`
- `docs/`：`capability-matrix.md`、`publish.example.json`
- `skills/publish-kit/`：Agent Skill 文档
- `tests/`：跨平台 Node 18/20/22 离线测试套件

## License

MIT，见 [LICENSE](LICENSE)。使用风险与合规提示见 [NOTICE](NOTICE)。
