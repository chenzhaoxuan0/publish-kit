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


---

# W1 里程碑 2 · 头条×2 + 视频号「定时发布」真填写 + 6 目标 live 实测

> 里程碑 1（抖音×3）见上文。里程碑 2 = 头条×2 + 视频号，**外加**把里程碑 1 的三个抖音目标一起做了 live 实测。
> 汇总表见 `w1-SUMMARY.md`。

## 1. 本轮做了什么

| 目标 | 新增/改动 | operation | publish-kit |
|---|---|---|---|
| `toutiao.video` | `lib/toutiao-schedule.mjs` + 驱动三分支 + schema `schedule_window` | `09e5b83` | `fec23e7` |
| `toutiao.article` | 同一 lib（`kind:'article'`）+ 驱动去掉「owner 决策项」拒绝分支 | `9948853` | `e8d5470` |
| `shipinhao.video` | `lib/shipinhao-schedule.mjs` + 驱动三分支 + schema `schedule_window` | `6e5856c` | `76b74e1` |
| 六目标 live | schema `verified_round` → `pk27-live` | `4925dae` | `351677f` |
| 测试修正 | 过时断言 + 点击预算 175→184 | `90a9e9d` | — |
| 矩阵 | 派生产物 | `12b0472` | `551f3e2` |

共用层：`lib/douyin-schedule.mjs` 的 `classifyScheduleSpec` / `resolveScheduleAt`（守窗）直接复用；
两个新 lib 只写「平台怎么填」。

## 2. 窗口取证

- 头条×2（视频 + 长文同款选择器）：页面文案原文「**请选择当前时间后 2小时 至 7天 进行定时发布**」
  → `min_ahead_minutes: 120` / `max_ahead_minutes: 10080` / `evidence: page_copy`；
  日期下拉实测恒 8 项（今天…+7 天）与文案互证。
- 视频号：**没有页面文案** → `evidence: probed`。实测约束：日历禁用过去时刻（小时列禁 < 当前小时）、
  平台预填默认 = 现在+2h 向上取整到整点、日历只能往后翻一个月（下个月整月可选 31/31）
  → `min_ahead_minutes: 60`（实用下界，平台硬约束只是「不能选过去」）/ `max_ahead_minutes: 43200`（30 天）。

## 3. 红线判定（重要）

头条的「定时发布」弹窗里那个主按钮：
- 长文 =「**预览并定时发布**」= 最终提交 → 绝不点；
- 视频 =「**定时发布**」= 与红线同义的提交动词，证据不足以断定它只上时间 → **按红线不点**。

→ bot 只把日/时/分选进定时控件 + 回读一致，弹窗留给人工点确认（与抖音口径一致：bot 设时间、人点最后的提交）。
视频号没有确认按钮：bot 填完就是「定时」态，终点停在「发表」前。

单测哨兵：假 page 给「弹窗主按钮 / 页面发布入口 / 发表」各挂 onClick 计数器，三条线断言恒为 0。

## 4. live 实测（6/6 PASS）

`submit --mode review` 单目标 publish.json → 回执里 `schedule_at` 的 `expected` 与 `actual` 全等
（`2026-12-31 20:00`），页面侧再抓一次 DOM 快照对账；每个目标抓完即关空间（不留定时稿）。

⚠ 本轮 **ego 截图接口 15s 超时**（环境级，连 `doctor` 探活截图也失败）→ 证据用 DOM 快照 + 回执 JSON。
证据文件：`w1/toutiao-video.md` / `w1/toutiao-article.md` / `w1/shipinhao-video.md` / `w1/w1-SUMMARY.md`。

## 5. 下一步（交 W2 / 主控）

1. **README 覆盖率表**：sync 会自动重写（191/236）——这几行是生成器机械产物且被 `README_DRIFT` 门禁要求，
   已随 `0fa8959` 单独提交（只动生成块，**没碰 W2 的任何手写 README 文字**）→ 集成时无需再处理。
2. **头条视频弹窗主按钮**：若 owner 批准一次可撤回验证，可把视频线升级成「点了主按钮再回读页脚」。
3. **点击预算 175→184**：理由写在测试注释里，后续迁到 clickVerified 就再调小。
4. **截图**：本机 ego 截图超时，要图片证据需先修 ego。

## 6. 全量测试收口（复跑）

- operation 全量 `node 06_tools/tests/run-all.mjs`：**71/74 suites passed (3 failed)**，417.50s。
  仅剩 3 个**既有失败**，同一根因：本 worktree 缺 gitignored 的
  `.agents/skills/ego-publish/config.yaml`（`p0-eval-harness-and-skip` / `p1-stateless-ssot-l2` /
  `r17-d1-ego-args-bridge`）→ 与本次改动无关，如实报告。
- 过程中修掉两处**被本轮改动撞过期**的既有断言（operation 提交 `d920bf5`）：
  ① 抖音×3 单测硬断言 `verified_round === 'pk27-offline'`，但 `4925dae` 已按任务书把 6 目标改成
     `pk27-live` → 改为 `/^pk27-(offline|live)$/`（不锁死轮次，与 M2 三个新测试同一口径）；
  ② `r9-followups` 的 `D-11b` 还在要求头条长文走「只读校验 + 交 owner 决定」的老形状 → 改为断言
     **新契约**：真填写 + 回读后如实上报、填不上报 failed 且明写「不会降级为立即发布」、
     只读校验分支仍在、旧 `schedule_needs_owner_decision` 分支已删。
- 嵌套仓 `node tests/run-all.mjs`：**16/16 PASS**（36.49s）。
- 脱敏 `secret-scanner.mjs --dir 06_tools/publish-kit`：**SCAN_CLEAN 0 hits**（206 文件）。
- `node 06_tools/sync-publish-kit.mjs`：**✓ files=129**（exported + gates passed，导出后无漂移）。
