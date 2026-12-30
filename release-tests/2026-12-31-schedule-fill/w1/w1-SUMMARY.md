# W1 汇总 · 定时发布「真填写」6 目标（publish-kit v2.7.0）

> 里程碑 1 = 抖音×3（`0e5ed97`→`2725ede`→`7d520ba`→`616d1ff`）；
> 里程碑 2 = 头条×2 + 视频号（本轮）；两轮合起来 6 个目标都 live 实测通过。

## 1. 逐目标一览

| 目标 | 窗口 min/max（分钟） | 依据 | 实现 | 单测 | live | 页面回读值 | 证据 |
|---|---|---|---|---|---|---|---|
| `douyin.article` | 120 / 20160 | 页面文案「支持2小时后及14天内的定时发布」 | M1（`lib/douyin-schedule.mjs`） | 9 | ✅ PASS | `2026-12-31 20:00`（`input[placeholder="日期和时间"]`） | space 96 · 回执 `douyin-article.attempt1.receipt.json` |
| `douyin.video` | 120 / 20160 | 同上 | M1 | 8 | ✅ PASS | `2026-12-31 20:00` | space 98 · 回执 `douyin-video.attempt1.receipt.json` |
| `douyin.image` | 120 / 20160 | 同上 | M1 | 8 | ✅ PASS | `2026-12-31 20:00` | space 100 · 回执 `douyin.attempt1.receipt.json` |
| `toutiao.video` | 120 / 10080 | 页面文案「请选择当前时间后 2小时 至 7天 进行定时发布」 | M2（`lib/toutiao-schedule.mjs`） | 11 | ✅ PASS | `2026-12-31 20:00`（弹窗 `span.timer-time`） | `w1/toutiao-video.md` · space 87/102 |
| `toutiao.article` | 120 / 10080 | 同上 | M2（共用同一 lib，`kind:'article'`） | 11 | ✅ PASS | `2026-12-31 20:00`（弹窗 `span.publish-time`） | `w1/toutiao-article.md` · space 88 |
| `shipinhao.video` | 60 / 43200 | **probed**（无文案）：面板禁过去时刻 + 日历只能翻到下个月 | M2（`lib/shipinhao-schedule.mjs`） | 11 | ✅ PASS | `2026-12-31 20:00`（主输入框，radio 定时=checked） | `w1/shipinhao-video.md` · space 89/103 |

**6/6 PASS，0 FAIL，0 pending**（无需 owner 扫码：实测前 `doctor --login` 9/9 平台已登录）。

## 2. 三个新目标的窗口（供 W2 集成直接抄）

| 目标 | `min_ahead_minutes` | `max_ahead_minutes` | `step_minutes` | `evidence` | 页面文案原文 |
|---|---|---|---|---|---|
| `toutiao.video` | 120 | 10080 | 1 | `page_copy` | 请选择当前时间后 2小时 至 7天 进行定时发布 |
| `toutiao.article` | 120 | 10080 | 1 | `page_copy` | 请选择当前时间后 2小时 至 7天 进行定时发布 |
| `shipinhao.video` | 60 | 43200 | 1 | `probed` | （无文案）日历禁过去时刻；平台预填默认 = 现在+2h 向上取整到整点；日历只能往后翻一个月（下个月整月可选 31/31） |

抖音×3（M1 已写）：120 / 20160 / 1 / `page_copy` /「支持2小时后及14天内的定时发布」。

## 3. 红线判定：弹窗里的「确认」按钮一律不点

| 目标 | 弹窗主按钮 | 判定 |
|---|---|---|
| `toutiao.article` | 「预览并定时发布」 | = 最终提交 → **绝不点**，交人工点 |
| `toutiao.video` | 「定时发布」 | 与红线同义的提交动词；页面另有独立红色「发布」入口，但**证据不足以断定**它只上时间不提交 → 按红线**不点**，交人工点 |
| `shipinhao.video` | 无（radio 态） | bot 填完即「定时」态生效，终点停在「发表」前 |
| 抖音×3 | 无独立确认（radio + 输入框） | bot 填完 + 回读，终点停在「定时发布」按钮前 |

单测哨兵：假 page 给「弹窗主按钮」「页面发布入口」「发表」各挂一个 `onClick` 计数器，三条线都断言为 0。

## 4. live 实测怎么跑的

- `node 06_tools/publish-kit/bin/publish-kit.mjs submit live-<target>.json --mode review --json`（单目标 publish.json，素材取 `w1/fixtures/`）
- `schedule_at` = `2026-12-31T20:00:00+08:00`（窗口内整分时刻）
- 抓证据：`w1/_probes/capture-space.mjs`（接管空间 → 读 DOM（含 wujie shadowRoot）→ 关空间）
- ⚠ **本轮截图全部失败**：ego 的 `Page.captureScreenshot` 15s 超时（环境级；同期 `doctor` 探活截图也超时）→ 证据用 **DOM 快照 + 回执 JSON**（比截图更硬：回执里有 expected/actual 两个值）
- 收尾：每个目标抓完证据即 `task.finish({keep:[]})` 关空间 → **不留定时稿**

## 5. 提交哈希

| 层 | 哈希 | 说明 |
|---|---|---|
| operation | `09e5b83` | feat(schedule): toutiao.video 真填写 |
| operation | `9948853` | feat(schedule): toutiao.article 真填写 |
| operation | `6e5856c` | feat(schedule): shipinhao.video 真填写 |
| operation | `90a9e9d` | test(schedule): 更新过时断言 + 点击预算 175→184（附理由） |
| operation | `4925dae` | feat(schedule): 6 目标 live 通过 → verified_round=pk27-live |
| operation | `12b0472` | docs(matrix): 能力矩阵派生产物 |
| publish-kit | `fec23e7` | feat(schedule): toutiao.video（导出 + 证据笔记） |
| publish-kit | `e8d5470` | feat(schedule): toutiao.article（导出 + 证据笔记） |
| publish-kit | `76b74e1` | feat(schedule): shipinhao.video（导出 + 证据笔记） |
| publish-kit | `351677f` | feat(schedule): 头条×2 + 视频号 live 实测通过（导出 + live 证据笔记） |
| publish-kit | `551f3e2` | docs(matrix): 能力矩阵派生产物 |
| publish-kit | `0fa8959` | docs(matrix): README 能力总览块随矩阵同步（生成器机械产物，README_DRIFT 门禁要求） |

## 6. 开放问题（给 W2 / 主控）

1. **README 覆盖率表已提交**：sync 会把嵌套仓 README 的覆盖率重写成 191/236（toutiao.article 8/9 → 9/9），
   这几行是生成器机械产物且被 `README_DRIFT` 门禁要求，已随 `0fa8959` 单独提交（只动了生成块，**没碰 W2 的任何手写 README 文字**）。
2. **头条「定时发布」弹窗主按钮**：视频页的「定时发布」到底是「只上时间」还是「按该时间提交」，
   本轮按红线**保守不点**。若 owner 愿意承担一次可撤回的验证（用测试号 + 测试视频），可在拿到证据后
   把 `lib/toutiao-schedule.mjs` 打开成「点了主按钮再回读页脚」的路径。
3. **点击预算上调 9**（175 → 184，附理由写在 `06_tools/tests/click-verified.test.mjs` 的注释里）；
   后续若把这两处迁到 clickVerified，把预算再调小。
4. **截图能力**：本机 ego 的截图接口现在 15s 超时（连 `doctor` 探活都失败）→ 证据链目前靠 DOM + 回执；
   若要图片证据，需要先修 ego 截图。

## 7. 门禁（收口复跑）

| 门禁 | 结果 |
|---|---|
| operation 全量 `06_tools/tests/run-all.mjs` | **71/74 suites passed（3 failed）**，417.50s |
| 剩余 3 个失败 | `p0-eval-harness-and-skip` / `p1-stateless-ssot-l2` / `r17-d1-ego-args-bridge`——同一根因：本 worktree 缺 gitignored 的 `.agents/skills/ego-publish/config.yaml`，与本次改动无关 |
| 嵌套仓 `tests/run-all.mjs` | **16/16 PASS**（36.49s） |
| 脱敏 `secret-scanner.mjs --dir 06_tools/publish-kit` | ✓ SCAN_CLEAN 0 hits（206 文件） |
| `sync-publish-kit.mjs` | ✓ files=129（exported + gates passed，导出后两仓无漂移） |

过程中修掉两处**被本轮改动撞过期**的既有断言（operation `d920bf5`）：
① 抖音×3 单测硬断言 `verified_round === 'pk27-offline'`（`4925dae` 已按任务书改成 `pk27-live`）→ 改为不锁死轮次；
② `r9-followups` 的 `D-11b` 还在要求头条长文走「只读校验 + 交 owner 决定」老形状 → 改为断言新契约
（真填写 + 回读后如实上报 / 填不上报 failed 且明写不降级 / 只读分支仍在 / 旧拒绝分支已删）。
