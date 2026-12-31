# publish-kit

致力于在低成本 computer use 和各社交媒体平台的 CLI 出来之前做最低成本的多平台分发方案。

[![Version](https://img.shields.io/badge/version-2.6.0-blue.svg)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](package.json)
[![Targets](https://img.shields.io/badge/targets-19%20auto%20%2B%203%20manual-orange.svg)](docs/capability-matrix.md)
[![CI](https://github.com/chenzhaoxuan0/publish-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/chenzhaoxuan0/publish-kit/actions/workflows/ci.yml)

**Local-First、Stateless、Agent-Native** 的纯 ESM 多平台图文 / 视频 / 长文自动填单工具集。  
用**单份 `publish.json` v2** 把标题、内联正文（或文件）、图集、视频与封面分发至 **22 个活跃目标（19 自动 + 3 人工）**：默认官方 API 的 3 个目标为 `youtube.video`、`wechat.newspic` 及按稿件分流的 `wechat.article`；浏览器通道（默认 EgoLite，含**零 API 成本 `x.post` 默认通道**）统一停在「发布」按钮前交由你本人点击；绝不自动发布、不托管 Cookie，无 `config.yaml` 即可直跑，凭据与截图严格隔离在仓外 `PUBLISH_KIT_HOME`。

---

## 60-Second Quickstart

需要 Node.js 18 或更高版本。请使用空目录保存示例，避免覆盖已有稿件。以下示例只做本地校验和预演，无需凭据、浏览器或媒体文件。

```bash
git clone https://github.com/chenzhaoxuan0/publish-kit.git
cd publish-kit
npm ci
node bin/publish-kit.mjs init --targets toutiao.post,x.post --out browser-demo.json --json
node bin/publish-kit.mjs validate browser-demo.json --json
node bin/publish-kit.mjs submit browser-demo.json --dry-run --json
```

除源码克隆外，也支持通过本地 `npm pack` 生成 tarball 或以 npm 包形式安装并使用 `publish-kit` 命令（`package.json` 的 `bin.publish-kit`）。

微头条和 X 都可以只写文字。预计返回 `VALIDATE_OK` 和 `DRY_RUN_OK`。也可直接校验仓库内的 `docs/publish.example.json`。查看 `targets` 中的状态、通道、终点、警告和拦截原因，`plan_slots[].side_effect` 描述真正执行时可能产生的操作。修正 `issues[].field_path` 指出的字段，素材路径相对 JSON 所在目录。某个目标缺素材时，其他有效目标仍会列出，真实提交会处理有效目标。不要重跑已经触达的目标。

### 执行前检查所选通道

```bash
node bin/publish-kit.mjs doctor browser-demo.json --json
node bin/publish-kit.mjs doctor --targets toutiao.post --browser ego-lite --json
node bin/publish-kit.mjs doctor --targets youtube.video,wechat.newspic --json
```

`doctor` 只检查本地前置条件，未验证登录或网络权限。默认浏览器为 EgoLite，可设置 `EGO_BROWSER_EXE`。纯 API 和人工备料目标无需浏览器。缺少所选通道的依赖时会返回非零。

### 可选 Chrome 通道（仅限 review 人工交接）

默认仍使用 EgoLite。选择 Chrome 时，工具在专属窗口内填单并停在发布前。下面的 PowerShell 示例沿用快速上手的 JSON，不打开浏览器。Chrome 通道要求 Node.js 20 以上、标准位置安装的 Google Chrome 稳定版和可选的 `playwright-core`。无需下载 Chromium。只用默认通道时可运行 `npm ci --omit=optional --ignore-scripts`。

```powershell
npm ci --include=optional --ignore-scripts
$dir = Join-Path $env:LOCALAPPDATA 'publish-kit\chrome-test-profile'
$review = @('--browser', 'chrome', '--chrome-profile', $dir, '--mode', 'review', '--json')
node bin/publish-kit.mjs doctor browser-demo.json @review
node bin/publish-kit.mjs validate browser-demo.json @review
node bin/publish-kit.mjs submit browser-demo.json --dry-run @review
```

- 也可在当前进程设置 `PUBLISH_KIT_BROWSER=chrome` 和 `PUBLISH_KIT_CHROME_PROFILE`。显式参数优先。**Chrome 浏览器目标始终需要显式传入 `--mode review`**，包括通过环境变量选择 Chrome 时。纯 API 目标与默认 EgoLite 沿用各自的模式规则。
- Windows 只用当前用户本地应用数据下的 `publish-kit\chrome-名称-profile` 专属绝对路径，名称可用英文字母和数字。其他系统使用 `~/.config/publish-kit` 下相同形式的绝对路径。禁止日常目录、链接、调试端口、复制登录数据或接管窗口。
- 命令行传入相对路径会在解析参数时退出 2。绝对路径若目录名不合规（例如含下划线）、位于规定范围外或指向链接，则由逐目标预检拦截。校验、预演及带文件的 doctor 返回 11，单独检查浏览器的 doctor 返回 10。缺少可选依赖 `playwright-core` 会报 `CHROME_DEPENDENCY_MISSING`（按提示执行 `npm ci --include=optional --ignore-scripts`）；Node.js 低于 20 会报 `CHROME_NODE_VERSION`；标准位置未找到正式版 Google Chrome 会报 `CHROME_NOT_FOUND`。多项缺失时查看 `issues[].field_path` 和 `fix_hint`，逐项补齐。
- 自检只查看本地文件和可见的锁标记。启动仍可能报告 `CHROME_PROFILE_BUSY_OR_LAUNCH_FAILED`。首次使用由本人在专属窗口登录、验证和授权。先人工检查、保存所有交接页，再正常关闭该目录的全部窗口，下次指定原目录即可复用登录状态。不要强关、删锁或自动重试。
- Chrome 仅处理 `review` 浏览器目标。对网页目标显式传 `--mode draft` 会返回 `UNSUPPORTED_MODE` / `CHROME_REVIEW_ONLY` 并提示改用 `--targets` + `--mode review`，而 API 草稿目标仍独立保留 `--mode draft`。同批串行，共用专属窗口，逐目标留页交人。可能上传素材或生成草稿，禁止付费、排期与发布。**禁止隐式降级**：失败不切换至 EgoLite 或 API。API 和人工目标独立决策，混合批次仍会处理有效目标，请先核对 `targets`。要检查 X 的浏览器路线请显式指定 `fields.transport="browser"`。
- **三阶段边界**：① 离线预演（`doctor` / `validate` / `submit --dry-run`，不启动浏览器、不验证登录或页面回读；16 个浏览器目标通过离线预演不代表实站支持或通过）→ ② 真实回读（实站执行填单并读回表单状态，未验证或失败的字段以回执为准）→ ③ 最终人工确认（本人核对、补齐并决定是否发布）。

先对真实的 `publish.json` 使用相同参数完成预检和预演，核对目标并取得授权后，可在同一 PowerShell 会话执行 `node bin/publish-kit.mjs submit .\publish.json @review`。这会实际填单，可能上传素材或写入草稿。遇到守卫报错立即停止并核对回执，勿重跑已触达的目标。

### 带素材的示例

先选自己的真实素材。下面分别需要一个 MP4 和一张 PNG。运行 `init` 只会写入 JSON，退出 0 代表文件已生成。请在 JSON 旁创建 `media` 目录，补齐列出的文件，或将 JSON 中的路径改为同一稿件目录下已有的素材。完成这一步后再校验。

```bash
node bin/publish-kit.mjs init --targets youtube.video --out api-demo.json --json
node bin/publish-kit.mjs init --targets weibo.post --out image-demo.json --json
# 暂停，在 api-demo.json 旁提供 media/clip.mp4，在 image-demo.json 旁提供 media/img-01.png
# 对应字段分别是 assets.video 和 assets.images[0]
node bin/publish-kit.mjs validate api-demo.json --json
node bin/publish-kit.mjs submit api-demo.json --dry-run --json
node bin/publish-kit.mjs validate image-demo.json --json
node bin/publish-kit.mjs submit image-demo.json --dry-run --json
```

`init` 只生成 JSON，`required_files` 列出需要自行提供的相对路径。微博视频和视频号使用 `assets.cover_3x4` 或 `assets.cover`，视频号需短标题。知乎视频请用 `assets.cover` 指向横版 16:9 文件（例如 `media/cover-16x9.png`），旧字段 `assets.cover_3x4` 也要求横版 16:9。B 站视频使用 `assets.cover_4x3` 或 `assets.cover`，另需标题和标签。公众号长文 API 草稿需要 `assets.cover`。超过 2 万字符或指定网页专属控件的长文改走网页交接，`--mode draft` 会阻断这类请求。微博长文混排请核对图序和版式，知乎正文可以使用 GIF。

仅在换成真实稿件并核对计划后执行 `node bin/publish-kit.mjs submit browser-demo.json --mode review --json`。浏览器会打开填单页并停在发布前。公众号 API 会写入草稿，YouTube 会真实上传私密视频。X 默认使用浏览器，已配置 X API 凭据或选择 `fields.transport="api"` 时 review 只生成请求预览。小红书仅备料交人。

---

## 一句话让 AI 帮你发（Agent Prompt Examples）

配合内置的 [`skills/publish-kit/SKILL.md`](skills/publish-kit/SKILL.md)（支持 **Claude Code / Codex / Cursor / ZCode / MCode / CodeBuddy / Antigravity**），直接说一句话即可完成校验与填单：

- **多平台图文**：`"用 publish-kit 把 ./post 目录发到微博图文、知乎想法和头条微头条，先 --dry-run 再 --mode review，停在发布按钮前。"`
- **视频一鱼多吃**：`"用 publish-kit init 生成 youtube.video,douyin.video,bilibili.video 的 publish.json，填好 ./demo.mp4 和标题，用 --mode review --dry-run 预演（去掉 --dry-run 会实际上传 YouTube 私密视频）。"`
- **长文分发**：`"用 publish-kit 把 ./article.md 推到公众号草稿箱、知乎专栏和头条文章，不要点群发。"`
- **X / Twitter 零成本浏览器填单或 API 预览**：`"用 publish-kit 校验 x.post（默认零 API 成本 EgoLite 浏览器填单，停在 tweetButton 前）；如果只想看 API payload 计划，加 X_TRANSPORT=api 跑 review dry-run，不要发线上。"`
- **低成本 Flash 批跑**：`"只跑 1 次 validate 和 1 次 submit --mode review --json，按回执里的 code 和 next_action 简洁汇报后停手。"`

安装命令：

```bash
node bin/publish-kit.mjs install-skill --agent claude   # ~/.claude/skills/publish-kit
node bin/publish-kit.mjs install-skill --agent codex    # ~/.codex/skills/publish-kit
node bin/publish-kit.mjs install-skill --agent cursor   # ~/.cursor/skills/publish-kit
node bin/publish-kit.mjs install-skill --agent agents   # ~/.agents/skills/publish-kit
node bin/publish-kit.mjs install-skill --agent all      # install to all presets
node bin/publish-kit.mjs install-skill --dir <custom>   # custom path (ZCode / MCode / CodeBuddy / etc.)
```

---

<!-- BEGIN:CAPABILITY-OVERVIEW -->
## 默认通道与控件覆盖（自动生成）

共 **22 个目标**。默认计划中，**19 个自动化目标**分为 16 个浏览器目标和 3 个官方 API 目标，另有 **3 个人工备料目标**。

覆盖率只统计契约中已支持的控件（✅ / 总可操作控件）。离线预演（`doctor` / `validate` / `submit --dry-run`）不会打开网页，不能据此推断实站成功率。真实回读需在实际填单后核对页面状态，最终发布仍须用户人工确认。

| 目标分组 | 控件覆盖率 | 默认行为 |
|---|---|---|
| 自动化目标 | **194/237 (81.9%)** | 实际通道由稿件和配置决定，请核对 `targets` |
| 官方 API 组 | **35/43 (81.4%)** | 公众号写草稿，YouTube Data API v3 在 review 下上传私密视频 |
| 浏览器组 | **159/194 (82.0%)** | 默认 EgoLite 填单，用户核对后决定是否发布 |

- `wechat.article` 依据正文长度和网页专属字段分流。`wechat.newspic` 的可选网页补项可能需要 EgoLite。
- `x.post` 默认使用浏览器。显式选择 X API v2 或配置相应凭据时，review 只生成请求预览。可用 `fields.transport="browser"` 锁定网页通道。
- 默认浏览器为 `ego-lite`。Chrome 是可选的人工交接通道，须显式指定 `--mode review`，不支持 `--mode draft`，不会自动发布。
- 上游备料前置（v2.6 SSOT）：支持 `spec`（精简目标规格）、`prep`（多目标最小封面集合 Set Cover + `--override` + `--emit-bundle`）、`count`（按 `code_points` / `utf16_units` / `utf8_bytes` / `x_weighted` 精准计量）。

| Target | 默认通道 | 历史耗时参考 | ✅ 支持 | ❌ 未支持 | ⚠️ 受限 | 🚫 红线 | 控件覆盖率 |
|---|---|---:|---:|---:|---:|---:|---|
| `bilibili.article`（B站专栏文章） | 默认 EgoLite | 125s | 12 | 0 | 1 | 1 | 12/13 (92.3%) |
| `bilibili.video`（B站） | 默认 EgoLite | 118s | 17 | 4 | 3 | 4 | 17/24 (70.8%) |
| `douyin.article`（抖音长文） | 默认 EgoLite | 100s | 10 | 1 | 0 | 1 | 10/11 (90.9%) |
| `douyin.image`（抖音） | 默认 EgoLite | 78s | 12 | 0 | 2 | 4 | 12/14 (85.7%) |
| `douyin.video`（抖音） | 默认 EgoLite | 90s | 13 | 0 | 2 | 4 | 13/15 (86.7%) |
| `shipinhao.video`（视频号） | 默认 EgoLite | 48s | 12 | 1 | 0 | 2 | 12/13 (92.3%) |
| `toutiao.article`（今日头条长文） | 默认 EgoLite | 90s | 9 | 0 | 0 | 3 | 9/9 (100.0%) |
| `toutiao.post`（头条微头条） | 默认 EgoLite | 35s | 6 | 2 | 0 | 2 | 6/8 (75.0%) |
| `toutiao.video`（头条视频） | 默认 EgoLite | — | 9 | 1 | 0 | 2 | 9/10 (90.0%) |
| `wechat.article`（公众号长文） | 默认官方 API，按稿件选择网页 | 40s | 14 | 3 | 2 | 4 | 14/19 (73.7%) |
| `wechat.newspic`（公众号） | 官方 API（可选 EgoLite 补项） | 21s | 7 | 2 | 1 | 1 | 7/10 (70.0%) |
| `weibo.article`（微博长文） | 默认 EgoLite | 90s | 8 | 2 | 0 | 1 | 8/10 (80.0%) |
| `weibo.post`（微博） | 默认 EgoLite | 28s | 7 | 1 | 0 | 1 | 7/8 (87.5%) |
| `weibo.video`（微博） | 默认 EgoLite | 82s | 12 | 1 | 1 | 1 | 12/14 (85.7%) |
| `x.post`（X） | 默认 EgoLite，可选 X API | 25s | 8 | 0 | 0 | 1 | 8/8 (100.0%) |
| `youtube.video`（YouTube） | 官方 API | 12s | 14 | 0 | 0 | 0 | 14/14 (100.0%) |
| `zhihu.article`（知乎专栏文章） | 默认 EgoLite | 90s | 9 | 5 | 2 | 1 | 9/16 (56.3%) |
| `zhihu.pin`（知乎） | 默认 EgoLite | 26s | 6 | 4 | 0 | 1 | 6/10 (60.0%) |
| `zhihu.video`（知乎） | 默认 EgoLite | 104s | 9 | 2 | 0 | 1 | 9/11 (81.8%) |
| `xiaohongshu.card_pack`（小红书卡片） | 人工备料（零自动化/零 HTTP） | — | 0 | 0 | 0 | 5 | — |
| `xiaohongshu.note`（小红书） | 人工备料（零自动化/零 HTTP） | — | 0 | 0 | 0 | 11 | — |
| `xiaohongshu.video`（小红书） | 人工备料（零自动化/零 HTTP） | — | 0 | 0 | 0 | 11 | — |

<details><summary>完整字段与坑位矩阵</summary>

详见 [`docs/capability-matrix.md`](docs/capability-matrix.md)（由 `node core/gen-capability-matrix.mjs` 从 `schemas/targets/*.json` 自动生成，CI 强制零漂移、零脱敏命中）。

</details>
<!-- END:CAPABILITY-OVERVIEW -->

---

## API-First Zero-Browser Quickstart

以下为 **3 个默认官方 API 路由目标（`youtube.video`、`wechat.newspic`，以及按稿件分流的 `wechat.article`）** 与 **1 个可选付费 X API v2 通道（默认零 API 成本 EgoLite 浏览器）**：

| Target | API / 通道 | `--mode review` 安全语义 | 所需环境变量 / 配置键 |
|---|---|---|---|
| `wechat.newspic` / `wechat.article` | 微信公众号草稿箱 API（≤20k 字） | 只写入草稿箱，绝不群发 | `WECHAT_APP_ID` / `WECHAT_APP_SECRET` |
| `youtube.video` | YouTube Data API v3 (Resumable，免费；描述字段用 **`fields.body`**，非 `description`) | **强制 `privacyStatus: "private"`**，按实际 API 响应回读并记录 `fields_report`（本轮 5/5 个核对字段通过） | `YOUTUBE_ACCESS_TOKEN` 或 `YOUTUBE_CLIENT_ID` / `YOUTUBE_CLIENT_SECRET` / `YOUTUBE_REFRESH_TOKEN`（受限网络加 `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY`） |
| `x.post` | **浏览器默认（零 API 成本，`x-post-browser.mjs`）** + 可选 X API v2（付费，`x-post.mjs`） | 浏览器停在 `tweetButton` 前交人点（6/6 控件已真机闭环，访问 `x.com` 需自备代理）；API 模式硬拦 dry-run 绝不发送线上 `POST /2/tweets` | 浏览器默认无需 API Key；如需 API v2：设 `X_TRANSPORT=api` 并配置 ① `X_ACCESS_TOKEN` ② `X_CLIENT_ID`+`X_REFRESH_TOKEN`（可选 `X_CLIENT_SECRET`）③ OAuth 1.0a 四键（忽略 app-only `X_BEARER_TOKEN`） |

```bash
# Optional read-only live auth probe (zero tweet posted / 1 YouTube quota unit; plain `doctor` stays 100% offline)
node bin/publish-kit.mjs doctor --probe-api --json
node bin/publish-kit.mjs doctor --probe-api youtube --json
node bin/publish-kit.mjs doctor --probe-api x --json
```

**凭据与截图外部隔离（永不入仓）**：

- 推荐直接通过环境变量注入，或写入仓外用户目录的 **`.env`** / **`config.yaml`**（`defaultUserDataDir()`；**严格拒收**仓库 cwd 或含 `.git` 目录下的 `.env`）：
  - Windows：`%LOCALAPPDATA%\publish-kit\.env` 或 `%LOCALAPPDATA%\publish-kit\config.yaml`
  - POSIX：`$XDG_CONFIG_HOME/publish-kit/.env`（或 `~/.config/publish-kit/.env`）
  - 仓内无 `config.yaml` 时自动回退上述用户目录 `config.yaml`；若激活文档缺失**凭据字段**，仅非显式配置来源且非 `--stateless` 模式下会回退读取用户目录 `config.yaml`（业务字段永不跨源泄漏）。
- 可用 `node bin/publish-kit.mjs doctor --json` 查看本机精确的 `envFilePath` / `envFilePresent` 与 `configPath`；环境变量优先级高于 `.env` 文件。
- 可通过 `PUBLISH_KIT_HOME` 覆写数据目录，通过 `PUBLISH_KIT_CONFIG` 指定配置文件路径，或通过 `OP_SCREENSHOT_DIR` 指定截图目录。
- **截图隔离与 EgoLite `__OP_ARGS__` IPC 桥接**：`screenshotDir()` 严格按 `globalThis.__OP_ARGS__.screenshot_dir` > `OP_SCREENSHOT_DIR` > 显式 `config.yaml` `publish.screenshot_dir`（仅文件存在时读取）> `globalThis.__OP_ARGS__.publish_kit_home/screenshots` > `OP_STATELESS=1` 或裸 `PUBLISH_KIT_HOME` 下的 `defaultUserDataDir()/screenshots` 解析（裸设 `PUBLISH_KIT_HOME` 无 `config.yaml` 绝不抛错）。宿主机 `ego-direct.mjs` / `publish-all.mjs` / `wechat.mjs` 会在 `__OP_ARGS__` 中显式桥接 `screenshot_dir` 与 `publish_kit_home`，确保仓内零 `screenshots/` 写入。
- 复制 [`config.example.yaml`](config.example.yaml) 到上述外部路径按需填入，**切勿提交真实凭据**。
- **YouTube `client_secret` 粘贴污染保护**：发网前校验 `YOUTUBE_CLIENT_SECRET`；含空白符或 `Authorization code=` 时立即返回 `invalid_client_secret_format`（exit `10`，零 HTTP 请求、零原始 secret 回显）。
- **凭据卫生提示**：在共享终端或 CI 测试无凭据预检前，请先清理环境变量（`unset X_* YOUTUBE_* WECHAT_*` / PowerShell `Remove-Item Env:X_*,Env:YOUTUBE_*,Env:WECHAT_*`）；即便设置了 `X_*`，`x.post --mode review` 仍硬拦绝不发线上 `POST /2/tweets`。

```bash
# Text-only X API request preview. No media or account needed.
node bin/publish-kit.mjs init --targets x.post --out x-preview.json
X_TRANSPORT=api node bin/publish-kit.mjs submit x-preview.json --mode review --dry-run --json
```

---

## CLI 退出码（Exit Codes）

| 退出码 | 典型 `code` | 含义与处置 |
|---:|---|---|
| `0` | `HANDOFF_READY` / `API_DRY_RUN_READY` / `VALIDATE_OK` / `DRY_RUN_OK` | 成功：表单已就绪待人工发布、API dry-run 计划已生成或校验/预演通过 |
| `2` | `INVALID_ARGS` | CLI 参数错误或 schema 参数不合法 |
| `10` | `LOGIN_REQUIRED`（浏览器）/ `CREDENTIALS_REQUIRED`（API）/ `invalid_client_secret_format` | 鉴权缺失或格式异常：浏览器需用户手动扫码；API 通道请查看槽位 `code` / `error` 中提示的缺失环境变量或 pre-network `client_secret` 粘贴污染提示（零回显，非浏览器登录问题） |
| `11` | `VALIDATE_FAILED` / `PLAN_BLOCKED` / `PARTIAL_PLAN_BLOCKED` | 校验或预演时部分、全部阻断均返回 11，不执行任何目标。实际执行时全阻断也返回 11 |
| `20` | `PARTIAL_BLOCKED_AND_COMPLETED` / `SLOT_FAILED` / `PARTIAL_FAILURE` | 实际执行时，有目标被阻断且其他驱动已成功处理，或发生执行错误。检查 `targets`、`blocked_slots`、`results` 与 `receipt_paths`，勿整批重试 |

> 例外情况包括仅剩人工备料且有阻断（`PARTIAL_MANUAL_WITH_BLOCKED`，11），以及驱动失败均由登录或凭据问题引起（10）。按逐目标原因处理，已触达目标需要人工核对。

## 定时发布（`fields.schedule_at`）

v2.7.0 起，定时发布**不再只是「只读校验」**：review 模式会按你给的具体时刻**真填进表单**、回读核对，**停在最终提交前**交本人点。

### 值格式与语义

| `fields.schedule_at` | 语义 | 行为 |
|---|---|---|
| `"2027-01-01T20:00:00+08:00"` | **真填写** | ISO-8601 带显式时区；兼容 `"YYYY-MM-DD HH:MM"` / `"YYYY-MM-DDTHH:MM"`（按 Asia/Shanghai 解释） |
| `true` / `"readonly_verify"` / `"verified_readonly"` | 旧版只读校验 | 只确认控件在位（开开关→核对→复原），**不改写页面上的值**，回执记 `verified_readonly`（**不是** `applied`） |
| `false` / 缺省 | 跳过 | 严格 skip-unset，零触碰 |

### 回执语义（v2.7.0 修正）

- 真填写成功 → `applied('schedule_at', …)` + `schedule_set: true`（`actual` 是**页面回读到的真实值**）。
- 只读校验 → `verified_readonly` 桶 + `schedule_set: false`。**旧版把只读校验记成 `applied(...,'verified_readonly')`，会被误读成「已定时」，v2.7.0 已改掉**，消费方（`cleanForAuto` / slot-report / 回执评估 / commit gate）同步修正。
- 填写失败 → `failed` + `scheduleFailed: true`：**不降级为立即发布**。

### 离线快速失败（`validate` / `doctor` / `submit --dry-run`）

| 错误码 | 触发 | 说明 |
|---|---|---|
| `SCHEDULE_FORMAT_INVALID` | 值不是合法时刻 / 不是合法 token | 消息给出期望格式 |
| `SCHEDULE_TOO_SOON` | 早于平台的最小提前量 | 消息写明该平台窗口（如「至少提前 30 分钟」） |
| `SCHEDULE_TOO_FAR` | 晚于平台的最大提前量 | 消息写明该平台窗口（如「不晚于 48 小时」） |
| `SCHEDULE_UNSUPPORTED` | 目标无定时能力 | 消息写明原因（页面无控件 / VIP 门控 / 策略禁止 / 未探测） |

### 全平台定时窗口表

| 目标 | 最小提前 | 最大提前 | 粒度 | 依据 | 状态 |
|---|---:|---:|---|---|---|
| `bilibili.video` | 5 分钟 | 15 天 | **5 分钟** | page_copy | ✅ 真填写（填入+回读，停在确认前；分钟列只有 `00,05,…,55` 五档，非 5 整倍自动吸附并告警） |
| `bilibili.article` | 2 小时 | 7 天 | 1 分钟 | page_copy | ✅ 真填写（**须在 `visibility=self` 之前**） |
| `zhihu.article` / `zhihu.pin` / `zhihu.video` | 30 分钟 | 48 小时 | 1 分钟 | page_copy | ✅ 真填写（弹窗设时刻 → 弹窗「确认」只写回表单） |
| `douyin.article` / `douyin.video` / `douyin.image` | 2 小时 | 14 天 | 1 分钟 | page_copy | ✅ 真填写（页面文案「支持2小时后及14天内的定时发布」；停在「定时发布」按钮前） |
| `toutiao.video` / `toutiao.article` | 2 小时 | 7 天 | 1 分钟 | page_copy | ✅ 真填写（页面文案「请选择当前时间后 2小时 至 7天 进行定时发布」；弹窗主按钮按红线不点） |
| `shipinhao.video` | 1 小时 | 30 天 | 1 分钟 | probed | ✅ 真填写（**无页面文案**：日历禁过去时刻、平台默认预填 now+2h 整点、日历只能往后翻一个月 → 实测窗口 60 ~ 43200 分钟；停在「发表」前） |
| `x.post`（浏览器） | 5 分钟 | 1 年 | 1 分钟 | docs | ✅ 真填写（安排表；**最终发帖仍 🚫**） |
| `youtube.video` | 15 分钟 | 1 年 | 1 分钟 | docs | ✅ API（`schedule_at` 是 `publish_at` 的别名；不真上传） |
| `wechat.article` | — | — | — | — | ❌ unsupported（定时发表在 `#js_send` 发表流程内，红线后） |
| `weibo.post` | — | — | — | — | ❌ unsupported（定时微博是 VIP 皇冠门控） |
| `toutiao.post` | — | — | — | probed | ❌ absent（微头条入口页无定时控件） |
| `weibo.article` | — | — | — | probed | ❌ absent（微博长文编辑器无定时控件） |
| `weibo.video` | — | — | — | probed | ❌ absent（视频发布页需先上传才渲染设置区；微博定时为 VIP 门控） |
| `wechat.newspic` | — | — | — | — | ❌ absent（2026-12-31 只读补探：贴图编辑器全页无任何定时控件/文案 → 只能立即发表） |
| `xiaohongshu.*` | — | — | — | — | 🚫 forbidden（红线：零自动化零 HTTP） |

> 上述 13 个「可定时 / 不可定时」判定背后的实测证据在 `release-tests/2026-12-31-schedule-fill/`（W1：抖音×3 / 视频号 / 头条×2；W2：B站×2 / 知乎×3 / X / YouTube / 公众号贴图×2 补探）。

> 窗口数值写在 SSOT（`schemas/targets/*.json` 的 `fields.schedule_at.schedule_window`），由 `lib/schedule-window.mjs` 统一消费；改动请改 schema，别改驱动。

### 示例（`publish.json`）

```json
{
  "schema_version": "2.0",
  "targets": {
    "zhihu.pin": {
      "enabled": true,
      "assets": { "images": ["media/img-01.png"] },
      "fields": {
        "body": "正文……",
        "schedule_at": "2027-01-01T20:00:00+08:00"
      }
    }
  }
}
```

填写成功后的终点：**页面停在带定时时刻的表单上**（知乎开关保持开启并显示所选时刻；X 的 composer 按钮变「Schedule」但**绝不点它**；B站留在定时态），最终那一下由本人点。

---

## 核心安全红线

1. **绝不点击「发布 / 提交 / 群发 / 定时确认」**：浏览器停在发布按钮前交人点；公众号只推草稿箱；YouTube `review` 强制 `private`；X API `review` 仅生成请求预览。
2. **绝不自动登录 / 过验证码 / 2FA**：登录失效立即回报 `LOGIN_REQUIRED`。
3. **未填字段严格跳过（skip-unset）**：无状态模式下禁用隐式 `ai_generated` / `hide_location` 默认勾选。
4. **小红书永久零自动化且零 HTTP**：仅 `manual-handoff` 备料。
5. **脱敏与漂移硬门禁**：CI 强制 `npm run check:matrix`、`npm run check:readme`、`npm run check:secrets` 全绿。

---

## 校验范围与生成文档说明

- 上方能力总览块与 [`docs/capability-matrix.md`](docs/capability-matrix.md) 均由 `core/gen-capability-matrix.mjs` 从 `schemas/targets/*.json` 自动生成，请勿手工编辑派生块。改动维护源或 schema 后，在仓库根目录运行 `node core/gen-capability-matrix.mjs` 和 `node core/gen-capability-matrix.mjs --update-readme README.md` 重新生成。
- v2.5.0 在 Chrome 159 上交接了 16 个浏览器目标，另有 3 个官方 API 目标完成草稿或私密上传回读，未公开发布。并用相同输入在 EgoLite 上完成 6/6 对照复核（`toutiao.post`、`weibo.post`、`zhihu.pin`、`douyin.image`、`bilibili.article`、`x.post`）。记录只反映当次环境和账号，详见 [CHANGELOG.md](CHANGELOG.md)。
- **执行器验收范围**：实机 19/19 主验收由 ZCode（GLM-5.3-Flash）执行；MCode（DeepSeek-Flash-1214）与 CodeBuddy（hy4flash-free）仅完成离线与防误发布门禁验收，未分别重跑全部 19 个实机目标。
- **v2.4.0 回执评估（EVAL）**：支持基于离线回执聚合四维统计，并提供 `--strict-denominator` 分母一致性校验（缺失实机成本或人工补操作次数如实标为 `unknown`）。
- 交接后请核对失败和未验证字段。本轮 `douyin.video` 需人工补封面（`failed: cover`）。`weibo.video` 的原创或二创选择、自主声明，以及 `douyin.article`、`weibo.article` 的封面、专栏或推荐设置由本人确认。
- 离线预演（16 个浏览器目标 / 22 条路由的 `doctor`、`validate`、`submit --dry-run`）仅验证契约、参数与本地前置条件，不代表真实页面回读通过；最终发布一律由本人核对并手动点击。

```bash
npm run check:matrix    # 校验 docs/capability-matrix.md 与 SSOT 零漂移
npm run check:readme    # 校验 README.md CAPABILITY-OVERVIEW 自动块零漂移
npm run check:secrets   # 脱敏与私密路径硬门禁（0 hits）
npm test                # 发行库原生用例与同步登记的核心离线用例
```

## 目录结构

- `bin/`：`publish-kit.mjs` CLI、`install-skill.mjs`、Windows PowerShell 辅助脚本
- `core/` 与 `core/lib/`：编排、校验、编译、`init-publish.mjs`、`scaffold-target.mjs`、能力矩阵生成与脱敏扫描器
- `lib/`：运行时底座、`config.mjs`、`click.mjs`、`form-controls.mjs`、`slot-report.mjs`、`wechat-api.mjs` 等
- `platforms/`：21 个 ESM 平台驱动（含 `youtube-video.mjs`、`x-post-browser.mjs`、`x-post.mjs`）
- `schemas/`：`publish.v1/v2.schema.json`、`assets.v1.schema.json`、`planned-targets.json` 与 22 份 `schemas/targets/*.json`
- `docs/`：`capability-matrix.md`、`publish.example.json`
- `skills/publish-kit/`：Flash-first 双语 Agent Skill 文档
- `tests/`：跨平台 Node 18/20/22 离线测试套件

## License

MIT，见 [LICENSE](LICENSE)。使用风险与合规提示见 [NOTICE](NOTICE)。
