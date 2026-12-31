# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.7.1] - 2026-12-31

补丁版，收录 2026-12-30 实证的两处缺陷修复，并将发布测试与宣传素材目录从推送流中隔离。

### 修复

- **凭据回退与配置隔离（`lib/config.mjs`）**：
  - *现象*：`config.yaml` 被 `.gitignore` 排除（凭据绝不入仓），镜像/新克隆或仓内配置缺项时，YouTube 等 API 通道触发 `CREDENTIALS_REQUIRED`（2026-12-30 实证）。
  - *根因与修复*：新增 `pickDefaultConfigPath()` / `resolveDefaultConfigPath()`，默认仓内 `config.yaml` 缺失时回退仓外用户目录 `PUBLISH_KIT_HOME` / `%LOCALAPPDATA%\publish-kit\config.yaml`（两处皆缺仍指向仓内路径以引导配置）；`hint()` 在激活文档缺失**凭据字段**（`CREDENTIAL_FIELDS` 白名单）时懒加载回退用户目录 `config.yaml`，业务字段绝不跨配置泄漏。同时收紧隔离闸门：显式指定配置来源（`__OP_ARGS__.configPath` / `OP_CONFIG_PATH` / `PUBLISH_KIT_CONFIG`）或处于 `--stateless`（`OP_STATELESS=1`）模式时，**禁用**用户目录兜底，保证单测、CI 与评测镜像的配置唯一权威。
  - *回归*：新增 `tests/config-userdir-fallback.test.mjs`。
- **知乎视频广告/活动弹层劫持恢复（`platforms/zhihu-video.mjs`）**：
  - *现象*：进入创作中心点击「开始创作 → 发视频」时，可能先弹出广告/活动遮罩，新开 popup 页会被广告跳至 `/topic/<id>/hot?…bidId=…&planId=…`，旧逻辑仅打印警告便继续执行，导致在错误页面上找不到视频上传入口（2026-12-30 实证）。
  - *根因与修复*：新增 `dismissZhihuPopups()` 安全关闭明确的广告/活动弹层关闭钮（`.Modal-closeButton`、`button[aria-label="关闭"]` 及 Modal/Ad 容器内 close 控件，仅在确有遮罩时按一次 Escape 兜底，严格避开发布/提交按钮且绝不主动导航离开）；新增 `isZhihuUploadVideoUrl()`，在上传入口未找到时先清理弹层再补扫，若 popup 被劫持则关闭该 popup 并直接 `goto /upload-video`（最多重试两次并复核 URL 确在 `/upload-video` 才继续）。
  - *回归*：新增 `tests/zhihu-video-ad-recovery.test.mjs`。

### 变更

- **`.gitignore`**：新增 `release-tests/`，后续发布测试包与宣传素材暂存目录不再进入仓库推送流（已跟踪的历史证据不受影响）。

## [2.7.0] - 2026-12-31

本版把「定时发布」从**只读校验**升级为**真填写（填入 + 回读）**：review 模式下按 `fields.schedule_at` 的未来时刻切到平台的定时控件、写入时刻、回读核对，**停在最终提交前**交本人点。默认语义不变（`false` / 缺省 = 跳过不动）；新增统一契约层与离线窗口校验。

### 新增与改进

- **统一契约层 `schedule_window` / `schedule_support`**：目标 schema 的 `fields.schedule_at` 里写平台窗口（`min_ahead_minutes` / `max_ahead_minutes` / `step_minutes` / `evidence` / `note`），无定时能力的目标写 `schedule_support`（`unsupported` / `absent` / `forbidden` / `unprobed` + 原因）。纯函数落在 `lib/schedule-window.mjs`，validator 与驱动共用同一份。
- **离线快速失败**：`validate` / `doctor` / `submit --dry-run` 注入 `now` 做窗口判断 —— 格式错 `SCHEDULE_FORMAT_INVALID`、太早 `SCHEDULE_TOO_SOON`、太晚 `SCHEDULE_TOO_FAR`、目标不支持 `SCHEDULE_UNSUPPORTED`（消息写明该平台窗口与原因）。
- **回执语义修正**：旧版 cancel-only 只读校验**不再记 `applied`**（此前 `applied(…,'verified_readonly')` 会被误读成「已定时」），改为独立的 `verified_readonly` 桶（`schedule_set: false`）；真填写成功才是 `applied` + `schedule_set: true`；失败是 `failed` + `scheduleFailed: true`（不降级为立即发布）。
- **13 个目标真填写（12 个 live 实测通过；YouTube 走 API 参数 `status.publishAt`，按约定不真上传）**：B站视频（分钟列仅 `00,05,…,55` 五档 = **5 分钟粒度**，非 5 整倍吸附并告警）、B站专栏（须在 `visibility=self` 之前）、知乎想法 / 专栏 / 视频、X（浏览器安排表）、YouTube（`schedule_at` 作为 `publish_at` 的别名，API 仍发 `status.publishAt`）、抖音图文 / 视频 / 文章（窗口 2 小时 ~ 14 天，依据页面文案「支持2小时后及14天内的定时发布」）、头条视频 / 文章（窗口 2 小时 ~ 7 天，依据页面文案「请选择当前时间后 2小时 至 7天 进行定时发布」；弹窗主按钮按红线不点）、视频号视频（窗口 1 小时 ~ 30 天，**无页面文案** → `probed`：日历禁过去时刻 + 只能往后翻一个月）。全部停在最终提交前交人工点：抖音停在「定时发布」按钮前、头条停在弹窗确认按钮前、视频号停在「发表」前。
- **只读探查结论（任务 C）**：公众号定时发表位于发表流程内（红线后）→ `unsupported`；微博定时是 VIP 皇冠门控 → `unsupported`；头条微头条 / 微博长文 / 微博视频入口页无定时控件 → `absent`；公众号图片消息（贴图）经 2026-12-31 只读补探确认编辑器全页无定时控件或文案 → `absent`（只能立即发表）。
- **实测证据**：`release-tests/2026-12-31-schedule-fill/`（W1：抖音×3 / 视频号 / 头条×2，6/6 PASS；W2：B站×2 / 知乎×3 / X 5 个真填写目标 5/5 PASS + 只读补探记录）。

### 变更

- `schedule_at` 兼容三种值：具体时刻字符串（ISO-8601 带显式时区，或 `YYYY-MM-DD HH:MM` / `YYYY-MM-DDTHH:MM` 按 Asia/Shanghai 解释）→ 真填写；`true` / `readonly_verify` / `verified_readonly` → 旧版只读校验；`false` / 缺省 → 跳过。
- 知乎「开启定时发布」弹窗的「确认」按钮**只在证据表明它只把时刻写回表单时**才点（开关保持开启、显示所选时刻、发布按钮仍在、无成功 toast、无提交请求）；X 的 `scheduledConfirmationPrimaryAction` 同理（点击后 composer 按钮变「Schedule」，但**绝不点它**）。
- B站专栏的定时必须在 `visibility=self` 之前处理（平台互斥：定时发布专栏不支持仅自己可见）。
- 能力矩阵 `schedule_at` 行如实标注：真填写 ✅（备注「fill+readback，停在确认前」）/ 仅校验 ⚠️ / 不可 ❌（写原因）。

## [2.6.0] - 2026-12-30

本版为上游备料前置（Upstream Prep）与 SSOT v2.6 扩展版本，新增离线 `spec` / `prep` / `count` CLI、自动生成备料参考文档与 CI 漂移门禁，并回填 7 项实站只读核验结果。默认浏览器仍为 `ego-lite`，可选 Chrome 159 人工交接通道保持不变；所有通道仍停在发布按钮前由本人确认。

### 新增与改进

- **SSOT v2.6 扩展（22 个活跃目标）**：全量补充 `required_tier`、`required_when`、四类字数计量单位（`unit`）、`assets.cover_spec` 与 `media_behaviors`；`registry`、`bundle-validator` 与 `init` 全面收敛至 SSOT，移除硬编码特判。
- **离线备料 CLI（`spec` / `prep` / `count`）**：
  - `publish-kit spec <target|csv> --json`：输出精简上游备料视图（封面规格、硬上限、分级字段与待核验标注）。
  - `publish-kit prep --targets <csv> [--mode min|recommended|full] [--override <path>] [--emit-bundle <path>]`：求解跨目标最严字数/格式约束与 Greedy Set Cover 最小封面比例集合；`--override` 守卫仅允许收窄约束；`--emit-bundle` 可直接产出 `publish.json` v2 骨架。
  - `publish-kit count --target <id> (--file <path> | --text <str>)`：按 SSOT 真实计量单位（`code_points` / `utf16_units` / `utf8_bytes` / `x_weighted`）统计字数并检测禁用字符。
- **渐进式披露 Skill 升级与 `check:prep` 门禁**：`skills/publish-kit/SKILL.md` 新增 Step 0 上游备料入口；新增自动生成的 `skills/publish-kit/references/upstream-prep.md` 与 `gen:prep` / `check:prep` 脚本，防止与 SSOT 漂移。

### 实站核验回填与修复

- **7 项只读实站核验回填与缺陷修复**：
  - `douyin.image`：`TITLE_MAX` 由 `30` 修正为 `20`。
  - `bilibili.video`：确认 `4:3 + 16:9` 双封面槽。
  - `douyin.video`：补充双封面槽说明。
  - `toutiao.article`：封面推荐 `4:3`、`20MB`，`title.min_len=2`。
  - `weibo.article`：封面建议 `16:9`、`20MB`，移出 `webp`。
  - `weibo.video`：确认支持 `16:9` 封面。
  - `bilibili.article`：封面 `≥600×336`，移出 `webp`。
  - `zhihu.pin`：确认支持 GIF 图片。
  - `youtube.video`：缩略图上限修正为 `50 MiB`（保留 `2 MiB` 兼容告警），新增 `tags ≤500` 字符校验。
  - `shipinhao.video`：4:3 分享封面槽显式标注 `pending_live_verify`。
- **修复 `secret-scanner.mjs` 误报**：在 git worktree 下 `.git` 为文本指针文件时跳过扫描，避免误报。

## [2.5.0] - 2026-12-29

本版汇总自 2.3.4 以来的改动。默认浏览器仍为 `ego-lite`，Chrome 159 可选。两种浏览器都停在发布前，由本人核对并决定是否发布。

### 新增与修复

- **2.3.5 · 素材隔离和回执**。每个目标独立暂存素材，避免同名文件互相覆盖，保留 X 单视频稿件。无状态执行隔离外部配置，修复字段回读和取消定时后的状态记录。每次尝试使用独立任务文件和回执，记录实际通道与对应关系。
- **2.4.0 · 统一预检与上手**。`init` 生成单文件示例并列出需自备的素材。`doctor` 可按稿件或目标检查本地条件，`validate`、`submit --dry-run` 和实际执行共用逐目标路由与阻断原因。混合批次请先核对可执行目标，避免重复处理已交接的稿件。
- **2.4.0 · 回执评估（EVAL）**。按回执核对各目标与字段的结果。本轮 `--strict-denominator` 检查通过，统计分母零漂移。缺少自动采集数据的实机执行成本和人工补操作次数保留为 `unknown`。
- **2.5.0 · Chrome 人工交接**。使用专属浏览器目录，显式指定 `--mode review`，不支持 `--mode draft`。防误发布守卫在导航前注册，在刷新、新页面和内嵌框架中校验。守卫失效时阻断危险操作，不自动重试或切换通道。交接后由本人接管页面。填单可能上传素材或保存草稿。
- **2.5.0 · YouTube Data API v3**。`review` 真实上传并强制 `private`。`fields_report` 按实际 API 响应核对字段，缺少回读标记为 `unverified`，值不匹配标记为 `failed`。

### 实机验收范围

19/19 个自动化目标各有一次实机交接记录，公开发布 0 次，未触发红线违规。离线预演只检查契约与本地条件，真实回读只证明当次实际返回的字段状态。最终人工确认仍需逐项核对。

| 通道 | 本轮结果 |
| --- | --- |
| 官方 API（3/3） | `wechat.article`（5.7 秒）和 `wechat.newspic`（6.7 秒）均从草稿箱回读通过。`youtube.video`（9.8 秒）为私密视频，5/5 个核对字段有真实 API 回读。 |
| Chrome 159（16/16） | 5 个图文与短帖、6 个视频、5 个长文目标完成交接。视频号封面通过 Shadow DOM 操作，知乎视频从实际缩略图地址回读，头条长文仅放行匹配的 `save=0` 草稿请求。人工补项见下文。 |
| EgoLite 对照（6/6） | 使用相同输入复核 `toutiao.post`、`weibo.post`、`zhihu.pin`、`douyin.image`、`bilibili.article`、`x.post`。 |

实机主验收由 ZCode（GLM-5.3-Flash）执行。离线与本地防误发布检查覆盖 ZCode、MCode（DeepSeek-Flash-1214）和 CodeBuddy（hy4flash-free）。后两者当日达到使用限额，未在三种执行器上分别重跑全部 19 个实机目标。

### 已知限制与人工确认

- `douyin.video` 在部分页面无法完成横竖封面编辑模式切换。本轮回执记为 `failed: cover`，需人工补封面。交接完成不代表所有字段通过。
- `weibo.video` 的原创或二创选择、自主声明由本人填写。`douyin.article` 和 `weibo.article` 的封面、专栏或推荐设置需按页面要求人工确认。
- `xiaohongshu.note`、`xiaohongshu.video`、`xiaohongshu.card_pack` 仅备料交人（`manual_handoff`），不进行浏览器操作或 HTTP 请求，未计入上述 19 个目标。

## [2.3.4] - 2026-12-26

### Fixed
- **`x.post` `reply_settings` 选中回读 settle / HoverCard 自动关闭 pill 校验（Wave 8X-5）**：点击目标选项后轮询最长 2000ms（150ms 间隔），支持 (a) `[role="radiogroup"]` 仍打开时的 `input[type="radio"].checked` / `svg >= 2` / `.r-1ck5maq svg` 延迟提交态，以及 (b) HoverCard 自动收起后通过 composer trigger pill（中英双语匹配，区分 `following` 与 `mutual`）验证成功；仅在弹层仍打开时才点主编辑器中心关闭（严禁 `Escape`）；超时未确认时输出紧凑结构化诊断（`rgStillOpen`、`pillText`、`pillAriaLabel`、`checkedLabels`）。
- **经 `__OP_ARGS__` 透传 `screenshot_dir` 跨越 EgoLite IPC（Wave 8X-5）**：EgoLite Node 运行时不继承宿主 `process.env`；宿主机 `ego-direct.mjs` / `publish-all.mjs` / `wechat.mjs` 现于 `__OP_ARGS__` 中显式桥接已解析的 `screenshot_dir` 与 `publish_kit_home`，确保截图严格落入 `<PUBLISH_KIT_HOME>/screenshots/` 而非回落 `%LOCALAPPDATA%`。
- **修复裸 `PUBLISH_KIT_HOME` 调用 `screenshotDir()` 抛错（Wave 8D-2 P3）**：`lib/config.mjs` `screenshotDir()` 优先级升级为 `__OP_ARGS__.screenshot_dir` > `OP_SCREENSHOT_DIR` > 仅在 `config.yaml` 存在时安全读取显式 `publish.screenshot_dir` > `__OP_ARGS__.publish_kit_home/screenshots` > `OP_STATELESS=1` 或裸 `PUBLISH_KIT_HOME` 下的 `defaultUserDataDir()/screenshots` > `WORKSPACE_DIR/05_ops/screenshots`，缺失 `config.yaml` 绝不抛错。

## [2.3.3] - 2026-12-26

### Fixed
- **`x.post` Case 2 ALT / 回复权限 / 定时实测根因修复（Wave 8X-4P）**：
  - `waitForXMediaReady` 现要求 `tweetButton` 真正 enabled（实测 `setInputFiles` 60ms 时按钮存在但禁用，~1.1–1.5s 才同时翻转）。
  - ALT 编辑视图改用异步轮询（150ms，上限 4.5s）定位可见 `[role="dialog"][aria-modal="true"] textarea[data-testid="altTextInput"]`（避开 BODY 内 Draft.js 隐藏镜像 `<textarea>`），保存点 `button[data-testid="endEditingButton"]`；**`finally` 保证任何分支退出 ALT 弹层**（优先 `button[data-testid="app-bar-back"]`，严禁 `Escape`），根治 `alt_textarea_missing` 与级联 `no coords`。
  - `reply_settings` 改为 document 全局异步轮询 HoverCard `[role="radiogroup"]`（150ms，上限 3s，≥2 项）；**移除对全 5 行共有的 `r-b88u0q` 依赖**，改为 `input[type="radio"].checked === true` / `svg >= 2` / `.r-1ck5maq svg`；点击主编辑器中心关闭并确认菜单归零。
  - `schedule_at` 严格限定 `[role="dialog"]` 触发器避开背景副本，等待 `/compose/post/schedule`（或标题 `安排表` / 5 个 `<select>`），`finally` **仅**点 `button[data-testid="app-bar-close"]` 安全取消并确认回到 `/compose/post`。
- **`lib/config.mjs` `screenshotDir()` 遵循 `PUBLISH_KIT_HOME`**：优先级收敛为 `OP_SCREENSHOT_DIR` > `config.yaml` 显式配置 > 无状态 / `PUBLISH_KIT_HOME` 下的 `defaultUserDataDir()/screenshots` > `WORKSPACE_DIR/05_ops/screenshots`，彻底阻止截图泄漏进 `publish-kit` 仓库目录。

### Changed
- **skill 文档与版本头自动同步（Wave 8D-1）**：`sync-publish-kit.mjs` 按目标 `package.json` 自动同步 `SKILL.md`、`INSTALL.md`、`references/commands.md`、`references/troubleshooting.md` 版本头至 `v2.3.3`；补齐 `x.post` `fields.schedule_at`（ISO-8601，cancel-only）、`invalid_client_secret_format` 排障条目、`<PUBLISH_KIT_HOME>/.env` 拒收 repo-cwd `.env` 与 Google/YouTube 代理变量（`NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY`）说明。

## [2.3.2] - 2026-12-26

### Fixed
- **`x-post-browser.mjs` 收尾崩溃修复（P0）**：`createSlotFinisher()` 直接返回可调用的 `finish` 函数而非 `{ finish() }` 对象；新增导出 `finalizeXBrowserSlot()` 正确调用 `finish('ready', fillRes, true)`，补齐 `markSideEffect('draft')` 与 `shot(page, STEP, 'ready')`，确保 `HANDOFF_READY` 回执完整保留 `filled` / `unverified` / `skipped` / `spaceId`（exit `0`）。
- **媒体就绪等待与 ALT / 回复限制 / 定时取消全分支日志**：新增导出 `waitForXMediaReady()`（300ms 轮询上限 6s，就绪即退）等待预览、`altTextWrapper` 与 `tweetButton` 稳定；ALT 改用 React 原生 setter + 优先点击保存按钮（兜底 `app-bar-close`）；定时取消校验增加关闭按钮轮询等待并记录 `closed_via_sheet_cancel` / `closed_via_app_bar_close`；为 `alt_texts`、`reply_settings`、`schedule_at` 的成功（`✓`）与 `unverified` 分支补齐显式 `[x-post-browser]` 日志。
- **投票 React 受控输入框修复**：投票选项与时长 `<select>` 改用 `HTMLInputElement.prototype` / `HTMLSelectElement.prototype` 原生 `value` setter + `_valueTracker.setValue` + 冒泡 `input` / `change` 事件，确保 X React 状态正确同步并启用 `tweetButton`。

## [2.3.1] - 2026-12-26

### Fixed
- **`x.post` 浏览器水合竞态误报 `LOGIN_REQUIRED` 修复 (`platforms/x-post-browser.mjs`)**：新增导出 `waitForXComposerOrLogin()`（默认等待 15s、500ms 轮询、登录表单需持续 3s 才报 `LOGIN_REQUIRED`），消除 `domcontentloaded` 后 1.5s 单次快照误把未水合 SPA 判为未登录的问题；`/i/flow/login` 等真实登录跳转仍即时报 `LOGIN_REQUIRED`，超时未见编辑器且非登录页则抛 `COMPOSER_NOT_FOUND` 并附结构化 `diag` JSON（`url`/`title`/`readyState`/`hasDialog`/`hasLoginForm`/`textSnippet`）；`page.goto` 增加复用页告警容错。
- **补齐 `schemas/targets/x.post.json` 可选字段 `schedule_at`**：与 `x-post-browser.mjs` 及 `publish-engine.mjs` 对齐（浏览器 review 模式仅做 cancel-only 安排表校验，绝不点击确认按钮；X API v2 无原生定时端点）。

## [2.3.0] - 2026-12-26

### Added
- **`x.post` 零 API 成本浏览器默认通道 (`platforms/x-post-browser.mjs`) + 混合路由**：基于 live DOM 探针实测选择器实现 EgoLite 填单（CJK×2 加权 280 字校验、dialog 域唯一 `fileInput` 媒体上传与 `altTextWrapper`、回复限制 `radiogroup` 门户加粗与勾标核验且禁 `Escape`、投票控件及异常清理、仅校验可取消的定时面板）；结构上零 `tweetButton` / `tweetButtonInline` / 确认按钮点击路径，统一停在发帖前返回 `HANDOFF_READY`。无 X API 凭据时默认走浏览器（$0 API 成本；访问 `x.com` 需用户自备代理）；配置凭据或设 `X_TRANSPORT=api` / `fields.transport: "api"` 时自动切换至可选官方 X API v2（`--mode review` 仍硬拦仅输出 `API_DRY_RUN_READY`）。
- **仓外 `PUBLISH_KIT_HOME/.env` 自动加载器**：`lib/config.mjs` 自动读取仓外 `<PUBLISH_KIT_HOME>/.env`（支持 `#` 注释、`export ` 前缀、单双引号；环境变量优先不覆盖），严格拒绝加载任何当前仓库 cwd 或含 `.git` 目录下的 `.env`。
- **`publish-kit doctor --json` 暴露 `envFilePath` 与 `envFilePresent`**：明确提示用户将 API 凭据放在仓外哪个 `.env` 文件。
- **Google OAuth `client_secret` 粘贴污染前置拦截**：`platforms/youtube-video.mjs` 在发网前拒绝含空白符或 `Authorization code=` 的异常值，返回 `invalid_client_secret_format`（零网络请求、不回显原始值）。

### Fixed
- **Bilibili `r12-01b` 32–33s 上传前空等与标签等待提速**：`platforms/bilibili.mjs` 新增 `waitForBiliUploadReady`（改用 `textContent` 免 reflow、即时识别登录跳转、15s 单次重载自愈替代 32–33s 被动空等）与 `waitForBiliTagCreated`（芯片出现即退出，替代每标签无条件 2.2–3.0s + 2.5–3.5s 盲等）。
- **公众号贴图 `wechat.newspic` 草稿副作用口径**：草稿入箱后 `sideEffect` 由 `material` 准确升格为 `draft`（与 `wechat-article.mjs` 对齐）。

## [2.2.3] - 2026-12-26

### Added
- **X (`x.post`) 真实 RFC 5849 OAuth 1.0a HMAC-SHA1 签名、OAuth 2.0 刷新与只读探针**：使用内置 `node:crypto`（零新依赖）替换原 OAuth 1.0a 占位头；新增 `X_CLIENT_ID` + `X_REFRESH_TOKEN`（可选 `X_CLIENT_SECRET`）自动换票；显式忽略 app-only `X_BEARER_TOKEN`；导出只读 `probeXCredentials()`（`GET /2/users/me`，绝不发帖）。
- **YouTube (`youtube.video`) 真实 RFC 2387 `multipart/related` 字幕上传与只读探针**：修复 `captions.insert` 发送真 JSON metadata + 原始 `.srt`/`.vtt` 二进制流；导出只读 `probeYoutubeCredentials()`（`channels.list?mine=true`，仅消耗 1 quota unit）。
- **`publish-kit doctor --probe-api [youtube|x]` CLI**：普通 `doctor` 保持 100% 离线零网络；加 `--probe-api` 按需执行只读鉴权探测（缺凭据 cleanly 返回 exit `10` + `CREDENTIALS_REQUIRED`）。
- **现代化 `config.example.yaml`**：移除旧 v1 `bin/init.cjs` / `publish-all.cjs` / `patchright` 注释，补齐 `platforms.youtube` 与 `platforms.x` 注释示例块。

### Fixed
- **Bilibili `bili-more` 300s 静默掉上传快失败提速**：`platforms/bilibili.mjs` 新增 `waitForBiliFormExpand`——真实上传/转码仍保留完整 `300s` 等待上限；若连续 `20s` 既无标题框也无 `上传中/转码中/剩余`，立即抛错交由重试开新页恢复（`r11-04c` / `r12-01b` 从 `374s/384s` 压降至约 `78s/88s`）。

## [2.2.2] - 2026-12-26

### Fixed
- **按平台精准化人类可读收尾文案（Polish #1）**：`x.post`（`API_DRY_RUN_READY`）与 `youtube.video`（`HANDOFF_READY` / `CREDENTIALS_REQUIRED`）不再输出公众号草稿箱、`mp.weixin.qq.com`、`永久素材`、`素材库配额` 或多余 `covers` 提醒；公众号永久素材配额提醒仅在真实上传素材数量 > 0 时打印。
- **准确化 `--dry-run` `side_effect` 文案（Polish #2）**：`x.post` 显示「API 仅生成请求预览（dry-run，不发帖、零副作用）」；`youtube.video` 显示「API 上传视频至 YouTube 私密态（YouTube Data API v3，强制 privacyStatus=private，不公开）」；公众号保持草稿箱语义。
- **退出码聚合优先级文档补齐（Polish #3）**：明确多目标运行中全为鉴权/凭据缺失时 exit `10` 优先于 exit `20`（`README.md`、`SKILL.md`、`troubleshooting.md`）。
- **无状态模式去内部术语（Polish #4）**：人类可读日志将 `[台账 ...]` / `台账：...` 改为 `[状态 ...]` / `状态：...`（保留 JSON `ledgerStatus` 字段向后兼容）。

## [2.2.1] - 2026-12-26

### Fixed
- **Canonical receipt 与 `API_DRY_RUN_READY` 编排闭环（F1）**：`platforms/x-post.mjs` 与 `platforms/youtube-video.mjs` 统一调用 `writeSlotResult` 落盘 `.ego-out/<slot>.attempt<N>.receipt.json`（覆盖成功与预网失败）；`API_DRY_RUN_READY` 视为安全成功（exit `0`）并正确回填 `receipt_paths`。
- **结构化诊断透传与退出码区分（F2）**：编排层原样保留驱动 `code` / `error` / `reason`（如 `CREDENTIALS_REQUIRED` 及其缺失环境变量列表，不再被压扁为 `退出码 10`）；严格区分 API `CREDENTIALS_REQUIRED` 与浏览器 `LOGIN_REQUIRED`（`next_action: CONFIGURE_API_CREDENTIALS`）。
- **允许纯文本 `x.post`（F3）**：预检不再要求 `x.post` 提供 `assets.images`；真正需要图集的目标在缺失时给出精确 v2 JSON 路径（`targets["<target>"].assets.images`）。
- **无歧义 `forcedPrivate` 审计标记（F4）**：`youtube.video --mode review` 明确输出 `forcedPrivate: true`、`privacyOverridden` 与 `requestedPrivacyStatus`。
- **无状态暂存隔离与清理（F5）**：`PUBLISH_KIT_HOME` 存在时改写至 `PUBLISH_KIT_HOME/.stateless-runs/<runId>`；`--dry-run` 零残留；实跑结束后自动清理重媒体拷贝目录（除非 `OP_KEEP_STAGE=1`）。
- **移除无状态错误文案中的内部 CLI 泄露（F6）**：不再提示外部不可用的 `op ledger release / confirm`。

### Changed
- **冷启动文档打磨（F7/F8）**：`README.md` 拆分零浏览器 API 快速上手与浏览器渠道示例，补充 `--version`、`--dry-run` 预检指引、完整退出码表（`0/2/10/11/20`）、环境变量卫生提示与 API 耗时脚注（同步更新 `SKILL.md` 与 `troubleshooting.md`）。

## [2.2.0] - 2026-12-26

### Added
- **22 活跃目标 + 0 待建（19 自动 + 3 人工），自动化覆盖率 80.5%（190/236），`❓=0 / 298` 控件**：新增官方 API 零浏览器通道 **`youtube.video`**（YouTube Data API v3 Resumable，14/14 = 100%，`--mode review` 强制 `privacyStatus: "private"`）与 **`x.post`**（X API v2 + v1.1 Media，7/7 = 100%，`--mode review` 硬拦 dry-run 绝不发线上 `POST /2/tweets`）。
- **`init` CLI 子命令**：`publish-kit init --targets <csv> [--out <file>] [--json]` 一键生成可通过 `validate` 的最小单文件 `publish.json` v2。
- **自动同步 `README.md` 能力总览门禁**：新增 `npm run check:readme`（`core/gen-capability-matrix.mjs --check-readme README.md`）并接入 GitHub Actions CI，强制价值/速度/成本基准与 22 目标表格零漂移。
- **Flash-first 双语 `SKILL.md` 与多 Agent 安装增强**：`bin/install-skill.mjs` 新增 `--agent claude|codex|cursor|agents|all`（兼容 `--target` 别名）。
- **新增 `tests/init-and-api-channels.test.mjs`**：覆盖 `publish-kit init`、`youtube.video` mock-HTTP review 强制 `private`、`x.post` mock-HTTP review 硬拦，以及空 `PUBLISH_KIT_HOME` 下 `check:readme` 确定性洁净校验。

### Live Milestones
- **R17–R21 22/22 live PASS**：`r17` 6/6、`r18` 3/3、`r19` 4/4、`r20a` 4/4、`r20b` 2/2、`r21` 3/3（Wave 5L 10/10 FULL GREEN，含 `r20-02` `douyin.image` 22/22、`r20-05` `shipinhao.video` 23/23、`r20-06` `wechat.article` 21/21）。

### Fixed
- **Wave 5A–6A 稳定性修复**：补齐 `douyin.image` `skipped_unset` 与定时校验顺序、`wechat.article` browser 路由与 `digest` `skipped_unset` 上报、`weibo.post` / `toutiao.post` 话题与定位控件、`shipinhao.video` 与 `wechat.article` 新增控件及 `PLAN_BLOCKED` 预留自动释放。

## [2.1.0] - 2026-12-26

### Added
- **20 活跃目标 + 0 待建，自动化覆盖率 67.3%（144/214），`❓=0 / 275` 控件清零**：同步全部 Wave 4A–4C-4 实证控件与能力矩阵更新（知乎文章 6 枚举创作声明/送礼物/内容来源、B站视频 5 声明/定时取消校验/字幕/粉丝动态、头条视频话题/定时取消校验、微博视频可见范围/允许剪辑关闭确认/关联原视频/合集/字幕、知乎想法评论权限/定时取消校验/圈子）。
- **`scaffold-target` CLI 子命令**：`publish-kit scaffold-target <platform>.<format>` 委托 `core/scaffold-target.mjs` 一键生成 schema + driver + test 骨架（支持 `--slot` / `--url` / `--out-dir` / `--dry-run` / `--force` / `--json`）。
- **共享只读定时校验基座**：`lib/form-controls.mjs` 新增 `verifySchedule`（严格 cancel-only，绝不点确认）。
- **新增 `tests/scaffold-target.test.mjs`**：临时目录隔离校验 `publish-kit` 布局骨架生成与安全守卫。

### Live Milestones
- `--group r17` **6/6 PASS** · `--group r18` **3/3 PASS** · `--group r19` **3/4 PASS**（`r19-02` 29/29、`r19-03` 22/22、`r19-04` 25/25；`r19-01` 21/24 持续推进）。

### Fixed
- **Clean-Runner CI 修复（`ecfa539`）**：修复无 `config.yaml` 环境下 `tests/stateless-submit.test.mjs` 退出清理时的 `cfg.reload()` 异常，并在 `tests/run-all.mjs` 打印完整失败输出。
- **平台稳定性修复**：修复 `toutiao.video` tags 数组透传与 `bilibili`/`weibo` 字幕路径中转；修复微博视频关闭「允许剪辑」确认框（「仍要关闭」/「保持开启」）遮罩清理与知乎想法重开定时发布竞态。

## [2.0.0] - 2026-12-26

### Added
- **ESM 单主干架构**：统一为纯 ESM（`"type": "module"`），移除 `patchright` 重依赖（唯一运行时依赖 `yaml`），显著加快 `npm ci` 与跨平台 CI。
- **单文件 `publish.json` v2 + 默认 `--stateless` 模式**：无需预生成 `assets.json` 或 `config.yaml`；支持内联 `fields.body`；未填字段严格跳过（零隐式 `ai_generated` / `hide_location` 勾选）；所有临时中转落在系统临时目录。
- **20 份 SSOT Target Schemas（17 自动 + 3 小红书人工）**：嵌入机器可读 `page_controls`，由 `core/gen-capability-matrix.mjs` 自动生成并校验 `docs/capability-matrix.md`（零漂移门禁 `npm run check:matrix`）。
- **统一安全与可靠性基座**：`lib/form-controls.mjs`、`lib/click.mjs`（`clickVerified` 坐标校验）、`lib/slot-report.mjs`（逐字段回读评估）、`core/lib/secret-scanner.mjs`（自安全硬脱敏扫描门禁 `npm run check:secrets`）。
- **独立 `publish-kit` CLI（`bin/publish-kit.mjs`）**：提供 `validate`、`submit`（默认 `--stateless`）、`schema list|show`、`matrix`、`doctor`、`install-skill`、`--version`、`--json`。
- **外部用户目录隔离**：`defaultUserDataDir()` 将 `config.yaml`、`wechat-ip.json` 与运行态缓存移至 `%LOCALAPPDATA%\publish-kit`（POSIX: `~/.config/publish-kit`），永不落入仓库。
- **跨平台离线测试套件（`tests/*.test.mjs`）**：覆盖脱敏自检、20 schema 与负例校验、`--stateless` 提交流程、`form-controls` / `clickVerified` / `slot-report` 及知乎视频 R17C/D/E 回归。

### Changed & Removed
- **移除旧 CJS 双轨文件**：删除旧 `bin/*.cjs`、`lib/*.cjs`、`lib/drivers/*.cjs`、`platforms/*.cjs`、`selftest.cjs` 与 `docs/manifest.example.yaml`；`bin/install-skill.cjs` 升级为 ESM `bin/install-skill.mjs`。
- **CI 升级**：GitHub Actions（Ubuntu & Windows × Node 18/20/22）新增 ESM 语法检查、`check:matrix`、`check:secrets`、`npm test`、`npm pack --dry-run`。

## [1.0.0] - 2026-12-13

首个面向公开发布与 AI Agent 工作流的正式版本。

### Added
- **15 条自动发布通道 + 1 条纯人工通道**：
  - 视频 (5)：抖音、B站、知乎、微博、视频号
  - 图文 (4)：抖音、微博九宫格、知乎想法、公众号贴图（官方草稿箱 API）
  - 长文 (6)：公众号（API ≤20,000 字 / 超限自动降级网页粘贴）、知乎专栏、微博长文、今日头条、B站专栏（TipTap 两段式 + PicGo 图床）、抖音文章
  - 人工 (1)：小红书（`via: manual`，零自动化且零 HTTP 请求）
- **一键安装 Agent Skill**：支持 `--target agents|claude|codex|all`、`--dir`、`--dry-run`、`--json`。
- **双驱动与 3 泳道并发编排**：支持多泳道并发调度与 Windows 窗口恢复。
- **Agent-Native `--json` 控制面**：语义退出码（`0/2/10/11/12/20/30`）与 `nextAction`。
- **非阻塞部分发布（Unbound-Gate）与防重/配额保护**：槽位级隔离、5 态防重（`sent_unconfirmed` 永不重试）、可选单账号日配额守卫。
- **开源工程配套**：GitHub Actions CI（Ubuntu & Windows × Node 18/20/22）、`CONTRIBUTING.md`、选择器失效 Issue 模板、240+ 项离线自检。

### Changed & Fixed
- **标题发布时自动智能缩短（`smartTrimTitle`）**：超各平台上限时自动缩短填单标题；视频号保留非法符号硬校验。
- **`--only` 别名解析与先筛再检**：支持中文平台别名，未选中平台缺物料不拖垮整单。
- **公众号 UTF-8 字节闸拆为参考线**：保留 `1265` 字符硬上限。
- **JSON 体检明细与零填单如实上报**：透传 `gateErrors`、`diagnosis`、`noSlots`。
- **抖音视频封面编辑器关框保护**：点击「完成」前滚入视口并复检关框。
