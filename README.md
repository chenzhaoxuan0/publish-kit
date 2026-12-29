# publish-kit

[![Version](https://img.shields.io/badge/version-2.3.4-blue.svg)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](package.json)
[![Targets](https://img.shields.io/badge/targets-19%20auto%20%2B%203%20manual-orange.svg)](docs/capability-matrix.md)
[![CI](https://github.com/chenzhaoxuan0/publish-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/chenzhaoxuan0/publish-kit/actions/workflows/ci.yml)

**Local-First、Stateless、Agent-Native** 的纯 ESM 多平台图文 / 视频 / 长文自动填单工具集。  
用**单份 `publish.json` v2** 把标题、内联正文（或文件）、图集、视频与封面分发至 **22 个活跃目标（19 自动 + 3 人工）**：YouTube / 公众号官方 API 通道零浏览器直连，浏览器通道（含**零 API 成本 `x.post` 默认通道**）统一停在「发布」按钮前交由你本人点击；绝不自动发布、不托管 Cookie，无 `config.yaml` 即可直跑，凭据与截图严格隔离在仓外 `PUBLISH_KIT_HOME`。

---

## 60-Second Quickstart

需要 Node.js 18 或更高版本。在仓库根目录准备依赖。以下示例只做本地校验和预演，无需凭据、浏览器或媒体文件。请使用空目录保存示例，避免覆盖已有稿件。

```bash
npm ci
node bin/publish-kit.mjs init --targets toutiao.post,x.post --out browser-demo.json --json
node bin/publish-kit.mjs validate browser-demo.json --json
node bin/publish-kit.mjs submit browser-demo.json --dry-run --json
```

微头条和 X 都可以只写文字。预计返回 `VALIDATE_OK` 和 `DRY_RUN_OK`。也可直接校验仓库内的 `docs/publish.example.json`。查看 `targets` 中的状态、通道、终点、警告和拦截原因，`plan_slots[].side_effect` 描述真正执行时可能产生的操作。修正 `issues[].field_path` 指出的字段，素材路径相对 JSON 所在目录。某个目标缺素材时，其他有效目标仍会列出，真实提交会处理有效目标。不要重跑已经触达的目标。

### 执行前检查所选通道

```bash
node bin/publish-kit.mjs doctor browser-demo.json --json
node bin/publish-kit.mjs doctor --targets toutiao.post --browser ego-lite --json
node bin/publish-kit.mjs doctor --targets youtube.video,wechat.newspic --json
```

`doctor` 只检查本地前置条件，未验证登录或网络权限。默认浏览器为 EgoLite，可设置 `EGO_BROWSER_EXE`。纯 API 和人工备料目标无需浏览器。缺少所选通道的依赖时会返回非零。

### Chrome 实验通道（当前仅做离线验收）

**导航后的发布保护尚待修复和复测，请勿用于真实站点。** 下面的 PowerShell 示例沿用快速上手的 JSON，不打开浏览器。Chrome 通道要求 Node.js 20 以上、标准位置安装的 Google Chrome 稳定版和可选的 `playwright-core`。无需下载 Chromium。只用默认通道时可运行 `npm ci --omit=optional --ignore-scripts`。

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
- 命令行传入相对路径会在解析参数时退出 2。绝对路径若目录名不合规（例如含下划线）、位于规定范围外或指向链接，则由逐目标预检拦截。校验、预演及带文件的 doctor 返回 11，单独检查浏览器的 doctor 返回 10。多项缺失时查看 `issues[].field_path` 和 `fix_hint`，逐项补齐。
- 自检只查看本地文件和可见的锁标记。启动仍可能报告 `CHROME_PROFILE_BUSY_OR_LAUNCH_FAILED`。待保护验收后，首次使用由本人在专属窗口登录、验证和授权。先人工检查、保存所有交接页，再正常关闭该目录的全部窗口，下次指定原目录即可复用登录状态。不要强关、删锁或自动重试。
- Chrome 仅处理 `review` 浏览器目标。同批串行，共用专属窗口，逐目标留页交人。可能上传素材或生成草稿，禁止付费、排期与发布。失败不切换浏览器。API 和人工目标独立决策，混合批次仍会处理有效目标，请先核对 `targets`。要检查 X 的浏览器路线请显式指定 `fields.transport="browser"`。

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
- **视频一鱼多吃**：`"用 publish-kit init 生成 youtube.video,douyin.video,bilibili.video 的 publish.json，填好 ./demo.mp4 和标题，review 模式预演（YouTube 自动强制 private）。"`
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
## 能帮你做多少事（SSOT 自动生成）

> **一键分发**：单份 `publish.json` 覆盖 **22 个活跃入口**（**19 自动** = 17 浏览器 + 2 官方 API；**3 人工备料**）。

| 维度 | 数值 | 说明 |
|---|---|---|
| 整体可自动化覆盖率 | **190/236 (80.5%)** | `✅ / (总 - 🚫)`，`❓ = 0` |
| 官方 API 通道覆盖率 | **21/24 (87.5%)** | YouTube Data API v3（免费）/ 微信公众号草稿箱（`x.post` 另支持可选付费 X API v2） |
| 浏览器填单通道覆盖率 | **169/212 (79.7%)** | EgoLite TaskSpace 并行填单（含零 API 成本 `x.post` 浏览器默认），默认停在发布按钮前交人点 |
| 单次手工填单替代量 | **最多 19 平台/次** | 1 份 `publish.json` 并发执行 + 严格 skip-unset |

### 速度与成本压测基准

- **零多模态截图循环**：全程基于确定性 DOM / 官方 API + JSON 回执，不依赖 VLM 反复看图重试。
- **Flash 模型 1–2 轮零重试完成**：推荐 GLM-5.3-Flash / DeepSeek-Flash / MiniMax M3.1 Flash / Hy4 Flash——结构化 `publish.json` + 单次 `validate`/`submit` 即可闭环，单次分发模型成本接近零。
- **实测中位耗时（秒）**：API 通道 **8–21s**（*有凭据真实上传耗时*：`youtube.video` 私密冒烟实测 **8.4s**；无凭据预检 / `X_TRANSPORT=api` `x.post --mode review` dry-run **<0.5s**）；短图文浏览器 **25–35s**；长文/视频浏览器 **48–125s**（多平台并发墙钟 ≈ 最慢单槽）。
- **`x.post` 混合通道说明**：默认零 API 成本 **EgoLite 浏览器填单**（`x-post-browser.mjs`，`$0` API 成本，真机 **3/3 `HANDOFF_READY`** / **6/6 控件全通**：`body` CJK×2 280、`images`、`alt_texts`、`reply_settings` pill 自动收起回读、cancel-only `schedule_at`、`poll`；`tweetButton` 3/3 存在未点击且 enabled；需用户自备访问 `x.com` 的代理）。可选官方 **X API v2**（`x-post.mjs`，需自备付费额度）：配置 X 凭据或设 `X_TRANSPORT=api` / `fields.transport: "api"` 时启用，`--mode review` 仍硬拦绝不发线上 `POST /2/tweets`。
- **`youtube.video` 真机实证（零浏览器）**：描述字段使用 **`fields.body`**（非 `description`）；resumable `videos.insert` + `thumbnails.set` + RFC 2387 `multipart/related` `captions.insert` 在 `--mode review` 下强制 `privacyStatus="private"`，真机冒烟 `AUTH_OK` + **`HANDOFF_READY` 8.4s**（`applied=[video,title,cover,subtitles]`，0 unverified；支持 `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY` 代理与 pre-network `invalid_client_secret_format` 拦截）。

### 全平台支持 / 不支持一览表

| Target | 通道 | 中位耗时 | ✅ 支持 | ❌ 未支持 | ⚠️ 受限 | 🚫 红线 | 覆盖率 |
|---|---|---:|---:|---:|---:|---:|---|
| `bilibili.article`（B站专栏文章） | Browser | 125s | 11 | 0 | 2 | 1 | 11/13 (84.6%) |
| `bilibili.video`（B站） | Browser | 118s | 17 | 4 | 3 | 4 | 17/24 (70.8%) |
| `douyin.article`（抖音长文） | Browser | 100s | 10 | 1 | 0 | 1 | 10/11 (90.9%) |
| `douyin.image`（抖音） | Browser | 78s | 12 | 0 | 2 | 4 | 12/14 (85.7%) |
| `douyin.video`（抖音） | Browser | 90s | 13 | 0 | 2 | 4 | 13/15 (86.7%) |
| `shipinhao.video`（视频号） | Browser | 48s | 12 | 1 | 0 | 2 | 12/13 (92.3%) |
| `toutiao.article`（今日头条长文） | Browser | 90s | 8 | 0 | 1 | 3 | 8/9 (88.9%) |
| `toutiao.post`（头条微头条） | Browser | 35s | 6 | 2 | 0 | 2 | 6/8 (75.0%) |
| `toutiao.video`（头条视频） | Browser | — | 9 | 1 | 0 | 2 | 9/10 (90.0%) |
| `wechat.article`（公众号长文） | Browser | 40s | 14 | 3 | 2 | 4 | 14/19 (73.7%) |
| `wechat.newspic`（公众号） | API | 21s | 7 | 2 | 1 | 1 | 7/10 (70.0%) |
| `weibo.article`（微博长文） | Browser | 90s | 8 | 2 | 0 | 1 | 8/10 (80.0%) |
| `weibo.post`（微博） | Browser | 28s | 7 | 1 | 0 | 1 | 7/8 (87.5%) |
| `weibo.video`（微博） | Browser | 82s | 12 | 1 | 1 | 1 | 12/14 (85.7%) |
| `x.post`（X） | Browser | 25s | 7 | 0 | 0 | 1 | 7/7 (100.0%) |
| `youtube.video`（YouTube） | API | 12s | 14 | 0 | 0 | 0 | 14/14 (100.0%) |
| `zhihu.article`（知乎专栏文章） | Browser | 90s | 9 | 5 | 2 | 1 | 9/16 (56.3%) |
| `zhihu.pin`（知乎） | Browser | 26s | 6 | 4 | 0 | 1 | 6/10 (60.0%) |
| `zhihu.video`（知乎） | Browser | 104s | 8 | 2 | 1 | 1 | 8/11 (72.7%) |
| `xiaohongshu.card_pack`（小红书卡片） | Manual | — | 0 | 0 | 0 | 5 | — |
| `xiaohongshu.note`（小红书） | Manual | — | 0 | 0 | 0 | 11 | — |
| `xiaohongshu.video`（小红书） | Manual | — | 0 | 0 | 0 | 11 | — |

<details><summary>完整字段与坑位矩阵</summary>

详见 [`docs/capability-matrix.md`](docs/capability-matrix.md)（由 `node core/gen-capability-matrix.mjs` 从 `schemas/targets/*.json` 自动生成，CI 强制零漂移、零脱敏命中）。

</details>
<!-- END:CAPABILITY-OVERVIEW -->

---

## API-First Zero-Browser Quickstart

以下为 **2 个默认零浏览器官方 API 通道（YouTube / 公众号）** 与 **1 个可选付费 X API v2 通道（默认零 API 成本 EgoLite 浏览器）**：

| Target | API / 通道 | `--mode review` 安全语义 | 所需环境变量 / 配置键 |
|---|---|---|---|
| `wechat.newspic` / `wechat.article` | 微信公众号草稿箱 API（≤20k 字） | 只写入草稿箱，绝不群发 | `WECHAT_APP_ID` / `WECHAT_APP_SECRET` |
| `youtube.video` | YouTube Data API v3 (Resumable，免费；描述字段用 **`fields.body`**，非 `description`) | **强制 `privacyStatus: "private"`**（resumable 上传 + `thumbnails.set` + RFC 2387 `multipart/related` `captions.insert` 已真机实证 **8.4s**） | `YOUTUBE_ACCESS_TOKEN` 或 `YOUTUBE_CLIENT_ID` / `YOUTUBE_CLIENT_SECRET` / `YOUTUBE_REFRESH_TOKEN`（受限网络加 `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY`） |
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

## 核心安全红线

1. **绝不点击「发布 / 提交 / 群发 / 定时确认」**：浏览器停在发布按钮前交人点；公众号只推草稿箱；YouTube `review` 强制 `private`；X `review` 硬拦仅 dry-run。
2. **绝不自动登录 / 过验证码 / 2FA**：登录失效立即回报 `LOGIN_REQUIRED`。
3. **未填字段严格跳过（skip-unset）**：无状态模式下禁用隐式 `ai_generated` / `hide_location` 默认勾选。
4. **小红书永久零自动化且零 HTTP**：仅 `manual-handoff` 备料。
5. **脱敏与漂移硬门禁**：CI 强制 `npm run check:matrix`、`npm run check:readme`、`npm run check:secrets` 全绿。

---

## 里程碑与工程校验

- **v2.3.4**：**22 活跃 + 0 待建（19 自动 + 3 人工）**，**190/236（80.5%）** 自动化覆盖率，`❓=0 / 298` 控件；API 切片 `youtube.video`（14/14）与 `x.post`（7/7）达成 100%。
- **全量 58/58 回归清单（零硬失败）**：`r17–r21` **22/22 PASS** + 历史浏览器回归 **35/35**（34 PASS / 1 SOFT / 0 FAIL，0 `LOGIN_REQUIRED`，`[space-cleanup]` **48/48** `op-*` 自动关闭）+ 负例 `16-negative-cases` 1/1（恰 10 errors）；B 站 `r12-01b` 从 **383.7s → 56.0s**（**6.8× 提速**）。
- **X 零成本浏览器默认真机闭环**：**3/3 `HANDOFF_READY`**（exit `0`、`$0` API 成本）、**6/6 控件全通**（`body` CJK×2 280 / `images` / `alt_texts` `alt_readback_ok` `modalExited=true` / `reply_settings` `pill_autoclosed` / cancel-only `schedule_at` / `poll`），`tweetButton` 3/3 存在未点击且 enabled；`shotDir()` 经 `__OP_ARGS__` 写入 `<PUBLISH_KIT_HOME>/screenshots/`，仓内零泄漏。
- **YouTube Data API v3 真机私密冒烟（脱敏）**：`doctor --probe-api youtube` 返回 `AUTH_OK`（`refresh_token`，1 quota unit）；`submit --mode review` **`HANDOFF_READY` 8.4s**，`privacyStatus="private"`（`forcedPrivate=true`），`applied=[video, title, cover, subtitles]`（0 unverified / 0 failed）。
- **冷启动 CLI & Skill 可用性**：**4/4 PASS（UX 10/10）**，4 份 `skills/publish-kit/*.md` 版本头自动同步至 `v2.3.4`，裸 `PUBLISH_KIT_HOME` 调用 `screenshotDir()` 安全不抛错。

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
