# W2 定时发布「真填写」工作笔记 (publish-kit v2.7.0)

> 断点续作记录。每完成一步追加一行：做了什么 / 下一步。

- 2026-12-31 接手：读到 spec；发现上一个进程留下大量未提交成果（外层 operation 仓 32 文件 modified + 11 untracked；嵌套 publish-kit 仓干净）。
- 2026-12-31 跑新测试：61 tests / 60 pass / 1 fail —— 唯一失败是 `schedule-fill-w2-x-post.test.mjs` 的红线自检 `assertNoPublishClick` 误报（X 的「确认安排时间（写回 composer，不是最终提交）」标签被 `提交` 关键词命中）。
- 2026-12-31 修 helper：`06_tools/tests/helpers/schedule-fill-fake.mjs` 的 `assertNoPublishClick` 白名单补 `确认安排|写回` → x-post 测试 4/4 通过。
- 2026-12-31 按逻辑块提交（外层仓）：13a1360 契约层 / b2ed1ca B站 / 4c41974 知乎 / 1683cb1 X / 26c5b7c YouTube / 3aebb55 schema / d849123 既有测试适配。
- 2026-12-31 工作区修复：本 worktree 缺 `04_skills/*` 目录联接与 gitignored 的 `.agents/skills/ego-publish/config.yaml` → 跑 `node 06_tools/link-skills.cjs` + 从主检出只读拷贝 config.yaml（gitignored，不入库）→ 外层 `06_tools/tests/run-all.mjs` 由 48/68 恢复到 **68/68 全绿**。
- 2026-12-31 外层门禁：`06_tools/tests/run-all.mjs` 68/68；嵌套 `tests/run-all.mjs` 16/16；矩阵三门禁（`--check` / `--check-readme` / `--check-prep`）全绿；脱敏扫描 0 命中。
- 2026-12-31 任务 C 只读探查（1 个 EgoLite 空间，4 个页面，只读 dump + 截图）：toutiao.post = 无定时控件；weibo.article = 无定时控件；weibo.video = 入口页仅上传区（无控件）+ 微博定时 VIP 门控；wechat.newspic = 只到公众号首页（贴图编辑器未进入，未确认）。→ 4 个 schema 回填 `schedule_support`（absent / absent / absent / unprobed）。
- 2026-12-31 live 实测（EgoLite，review 模式，窗口内时刻）：
  - `x.post` **PASS**：schedule_at applied，expected/actual 均 `2027-01-05 10:15`，最终 Post/Schedule 零点击。
  - `zhihu.pin` **PARTIAL**：标题/正文/2 图已填并回读；schedule_at 两次都卡在「弹窗已确认并关闭」之后的**页面级取证**（开关勾选态与页面时刻文本都读不到）→ 驱动如实报 failed，不降级为立即发布。
  - `bilibili.article` **FAIL**：`schedule_date_pick_failed` —— `div.date-time-picker` 的 `.date-input` 不是 INPUT，原生 setter 不可用；回退路径按「整日期文本」找不到选项（日历格只显示日号）→ 需要一次 DOM 探针拿面板结构再改。
  - `bilibili.video` / `zhihu.article` / `zhihu.video`：pending（需先上传素材；本轮额度留给其他目标与交付）。`youtube.video`：按 spec 不真上传。
- 2026-12-31 清理：实测产生的 EgoLite 空间（57/58）已用官方 `takeOverTaskSpace` + `task.finish({keep:[]})` 收掉；owner 空间（id 0 与 id 33）未碰。
- 下一步：写 `w2-SUMMARY.md` → 提交嵌套仓（bundle 代码+文档+证据）→ 向主控汇报。
