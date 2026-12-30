# W1 里程碑 1 · 抖音×3「定时发布」真填写（publish-kit v2.7.0）

> 范围：**只做抖音三个目标**（douyin.article / douyin.video / douyin.image）的定时发布**真填写**。
> 视频号、头条×2 由主控另派；能力矩阵 md 由 W2 集成时统一生成。
> ⚠ 本里程碑**不做 live 实测**（live 统一安排在下一里程碑）。

## 1. 做了什么

| 目标 | 改动点 | 提交（operation） |
|---|---|---|
| douyin.article | `platforms/douyin-article.mjs`：删掉「review 模式只读校验」闸门（`allowScheduleWrite`），具体时刻改走真填写 | `0e5ed97` |
| douyin.video | `platforms/douyin-video.mjs`：cancel-only `verifyDouyinSchedule` → 三分支（fill / readonly / skip-unset） | `2725ede` |
| douyin.image | `platforms/douyin.mjs`：删「douyin.image 不支持定时发布」阻断分支；窗口校验不再抛错中断驱动 | `7d520ba` |

共用层（`lib/douyin-schedule.mjs`）：

- `resolveScheduleAt(spec, { now, minAheadMin, maxAheadMin })`：新增可选 `maxAheadMin`（默认 20160）；
  越界抛**带 code** 的错（`schedule_too_soon` / `schedule_too_far` / `schedule_parse_failed`）；
  时刻一律按 **Asia/Shanghai** 挂钟时间解析，支持 ISO-8601 带时区（`2027-01-01T20:00:00+08:00` / `…Z`）、
  本地无时区（`2027-01-01 20:00` / `…T20:00`）、只给时刻（`20:00`，不足 2h 顺延明天）。
- `fillDouyinSchedule(page, spec, …)`：resolve → `selectSchedule` 真填 → 回读，统一返回
  `{ ok, set, value, target, minutesAhead, code, reason }`。
- `classifyScheduleSpec(raw)` + `SCHEDULE_MODE`：三分支统一判定
  （具体时刻=FILL / `true`·`readonly_verify`·`verified_readonly`=READONLY / 缺省·false·空串=SKIP）。
- `selectSchedule` / `clearStaleOverlays`：新增可选延时与超时注入口（离线单测用，不影响线上节奏）。

回执语义（三个目标一致）：

- 填写成功 → `fieldsReport.applied('schedule_at', src, 想填的值, 页面回读的真实值)` + `scheduleSet: true`
- 旧版只读校验 → `applied(…, 'verified_readonly', …)`（保留兼容，未改共享回执消费方）
- 填写失败 / 越界 → `fieldsReport.failed('schedule_at', src, …, code)` + `scheduleFailed: true`
- **绝不降级为立即发布**：排期失败一律交还人工（douyin.image 走 `publish-commit` 的 `scheduleFailed` 闸门）。
- **定时稿绝不自动提交**：填了定时就交人工点最后的「定时发布」（douyin.video 的
  `allowAutoHere` 增加 `&& !scheduleRequested`；douyin.image 直接走 handoff 分支）。

单测（operation 层，`node 06_tools/tests/run-all.mjs` 已注册）：

- `06_tools/tests/schedule-fill-w1-douyin-article.test.mjs`（9 个）
- `06_tools/tests/schedule-fill-w1-douyin-video.test.mjs`（8 个）
- `06_tools/tests/schedule-fill-w1-douyin-image.test.mjs`（8 个）
- 共用假 page：`06_tools/tests/helpers/fake-schedule-page.mjs`

覆盖：三分支判定、窗口边界（min-1/min/max/max+1）、格式解析（ISO 带时区 / 本地无时区 / HH:MM）、
真填写+回读一致、填不上不降级、越界零触碰、平台改版不点发布、driver 接线与顺序要求
（定时填写必须早于 `/poster/` 封面路由 —— Wave 6A-fix D1）、schema `schedule_window` 落库。

## 2. 抖音登录态

- **登录态有效**：本目录下 `_probes/probe-douyin-article*.json` 是 2026-12-31 03:17–03:18（GMT+8）跑的
  **live 只读探针**，已经进到抖音长文发布页并成功切到「定时发布」、打开日期面板、写入并回读时间
  （`2027-01-05 20:00` / `2027-01-06 21:30`），说明当时 ego lite 空间里的抖音创作者会话是登录态。
- 本里程碑**没有**做任何 live 实测，也没有触发登录/扫码/验证码流程（红线：不自动登录）。
- 下一里程碑做 live 实测前仍需**重新确认登录态**（`node 06_tools/check-login.mjs` 或 `doctor --login`）；
  若失效 → 立即停手交 owner 扫码，不自动登录。

## 3. 平台窗口取证

- 页面文案原文（探针抓到的 DOM 文案）：
  「**支持2小时后及14天内的定时发布**。发布后如需修改时间，可前往作品管理修改」
  → 写进三个目标的 `fields.schedule_at.schedule_window`：
  `min_ahead_minutes: 120` / `max_ahead_minutes: 20160` / `step_minutes: 1` / `evidence: "page_copy"`。
- 控件：`label.radio-d4zkru`（文案精确等于「定时发布」）→ `input[placeholder="日期和时间"]`，
  格式 `yyyy-MM-dd HH:mm`（不选时平台预填 = 现在 + 2 小时）。
- ⚠ 探针实测的**坑**：写入一个**无效时刻**时页面会**静默回退成默认值**（now+2h）且无 toast。
  → 驱动必须**回读比对**（本实现就是回读比对），不一致即判失败并交人工，绝不当作已填上。

## 4. 下一步

1. **live 实测**（下一里程碑）：三个目标各一次 `--mode review`，确认「填入 + 回读一致 + 停在定时发布按钮前 + 未点任何提交」，
   截图留证，测完把表单恢复「立即发布」或直接关空间（不留定时稿件）。
2. **头条×2 + 视频号**：由主控另派（窗口未知，需探页面文案取证）。
3. **能力矩阵 md**：本里程碑**未重新生成**（sync 门禁自动改动的 `docs/capability-matrix.md` 已回退），
   统一由 W2 集成时生成。

## 5. 交接备注

- `_probes/`、`shots/`、`fixtures/` 是探针产物（未入库）：探针脚本里带本机绝对路径与账号 id，
  已就地脱敏（`%USERPROFILE%` / `<brand>` / `<account-id>`）以便通过 secret-scanner 门禁。
- 三个目标的 `page_controls[].schedule_at` 已改为 `verified_round: pk27-offline` /
  `notes: "fill+readback，停在确认前"`。
