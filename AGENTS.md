# AGENTS.md

AI Agent 操作说明（人类用户请读 [README.md](README.md)）。聚焦版 Skill 见 [`skills/publish-kit/SKILL.md`](skills/publish-kit/SKILL.md)。

---

## 不可打破红线

1. **绝不点击「发布 / 发送 / 发表 / 提交投稿 / 定时确认」**：默认停在发布按钮前交人点；公众号只推草稿箱。
2. **绝不自动登录、不过验证码、不碰 2FA**：登录失效立即报 `LOGIN_REQUIRED` 让用户扫码。
3. **绝不猜业务字段**：合集 / 专栏 / 分区 / 频道 / 领域留空即跳过并告警；无状态模式下禁用隐式 `ai_generated` 与 `hide_location` 默认勾选。
4. **绝不重复发布 / 绝不重试 `sent_unconfirmed`**：禁止传 `--allow-repeat` 或 `--force` 硬闯。
5. **小红书永久零自动化且零 HTTP**：`xiaohongshu.note` / `card_pack` / `video` 仅备料交人工。
6. **单轮 `--json` 即停**：解析返回 JSON 的 `code`、`next_action`、`exitCode`、`issues` 后立即汇报停止，勿盲目重跑。

---

## Chrome 人工交接通道

默认使用 EgoLite（仅默认通道可用 `npm ci --omit=optional --ignore-scripts`）。可选 Chrome 仅支持 review 人工交接。用 Node 20 以上和可选 `playwright-core`（执行 `npm ci --include=optional --ignore-scripts`；缺失报 `CHROME_DEPENDENCY_MISSING`），给 `doctor`、`validate`、`submit --dry-run` 及经用户授权的实际 `submit` 传入相同参数 `--browser chrome --chrome-profile <专属绝对路径> --mode review`。显式传 `--mode draft` 会阻断网页目标并提示改用 `--mode review`。相对路径返回参数错 `2`，无效绝对路径在带文件预检返回 `11`、独立 `doctor` 返回 `10`。不接管窗口，不自动授权、付费、排期或发布，**失败禁止隐式降级到 EgoLite 或 API**。人工保存交接页并正常关闭专属窗口后才能复用。守卫报错即停，逐项报告回执中的失败与未验证字段（含 `douyin.video` 封面、`weibo.video` 原创/二创与自主声明、`douyin.article` 与 `weibo.article` 封面/专栏/推荐设置的人工确认提示）。官方 API 和人工备料单独判断。离线预演 ≠ 真实回读 ≠ 最终人工确认，勿把 16 个浏览器目标的离线预演写成实站通过。

## 标准单文件工作流

```bash
# 生成最小单文件 publish.json v2（可选）
node bin/publish-kit.mjs init --targets toutiao.post,x.post --out browser-demo.json --json

# 查看 22 个 SSOT 目标与环境状态（无需 config.yaml）
node bin/publish-kit.mjs schema list --json
node bin/publish-kit.mjs doctor --json

# 校验与预演单份 publish.json v2（默认 --stateless）
node bin/publish-kit.mjs validate browser-demo.json --json
node bin/publish-kit.mjs submit browser-demo.json --dry-run --json
node bin/publish-kit.mjs doctor browser-demo.json --json

# 仅在用户授权后对实际稿件执行，不提交示例。混合批次中未阻断的目标仍会处理。
node bin/publish-kit.mjs submit <path/to/publish.json> --mode review --json

# 能力矩阵 / README 漂移门禁 / 脱敏门禁 / 离线测试
npm run check:matrix
npm run check:readme
npm run check:secrets
npm test
```

## 关键回执语义

- `init` 只写 JSON。先按 `required_files` 补齐真实素材，再校验。
- `VALIDATE_FAILED` / `PLAN_BLOCKED` / `PARTIAL_PLAN_BLOCKED`（exit 11）表示校验或预演存在阻断，按 `targets` 和 `blocked_slots` 回报。
- `PARTIAL_BLOCKED_AND_COMPLETED`（exit 20）表示有目标已执行，另有目标被阻断。逐项查回执，勿整批重跑。
- `LOGIN_REQUIRED`（exit 10）：登录态失效，请用户在浏览器窗口手动扫码。
- `HANDOFF_TO_HUMAN`（`HANDOFF_READY`）：已填好表单并交割给用户，**等待人工点击发布**（不是失败）；伴随的 `review` 警告文案属信息性交割提示。
- `NO_SLOTS`：0 个可运行槽位执行（`next_action=REPORT_AND_STOP`），查看 `dropped_slots` / `drop_reason` / `blocked_slots`。
- `report.missing`：同时混合「可选未填」与「合规未填」两类条目，需结合 `field_sources` 与 `risks` 区分。
- 相对媒体路径一律相对 **`publish.json` 所在目录** 解析。

## 外部配置与用户目录

- 默认路径由 `lib/config.mjs` 的 `defaultUserDataDir()` 决定：
  - Windows：`%LOCALAPPDATA%\publish-kit\`
  - POSIX：`$XDG_CONFIG_HOME/publish-kit/` 或 `~/.config/publish-kit/`
- 环境变量 `PUBLISH_KIT_HOME` 可覆写目录，`PUBLISH_KIT_CONFIG` 可显式指定 `config.yaml`。
- `--stateless`（`submit` 默认开启）无需任何 `config.yaml`，不写入仓库目录。

## 开发与校验纪律

- 禁止使用 `import.meta.dirname`（需兼容 Node 18/20/22）。
- 改任何驱动/schema 后必须跑通：`node --check`、`npm run check:matrix`、`npm run check:secrets`、`npm test`。
