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
- 2026-12-31 W2 续作 接手：先读 w2-SUMMARY.md + NOTES.md；沿用上轮契约（具体时刻→真填写+回读+留表单；true/readonly_verify→只读；失败→failed+scheduleFailed 不降级）。
- 2026-12-31 B站专栏（bilibili.article）DOM 探针 2 次（w2/bilibili-article-probe*.json）：真实结构 = `div.date-time-picker` → `div.date-input`（**不是 INPUT**，是可点 div）→ 点开出 `div.calendar-popup`（表头 `div.current-month`「2026年 12月」+ `svg.nav-icon` 翻月 + `div.calendar-grid > div.date-cell`（文本只有日号，class 带 disabled/other-month/today））；时间侧 `div.time-input` → `div.time-popup > div.time-columns > div.time-column`（24 个 .time-item 时 / 60 个 .time-item 分）+ `button.confirm-button`「确定」。回读值：`.date-input-text` = `2026-12-31`、`.time-input-text` = `07:17`。
- 2026-12-31 修 bilibili.article：`platforms/bilibili-opus.mjs` 的 `fillOpusSchedule` 按真实结构重写（翻月→点日格→选时分→点「确定」写回→回读两个显示值）；删掉已证伪的「原生 input setter」路径；补 `sleep` 导入（老代码用未导入的 sleep → 潜在 ReferenceError）。单测 `06_tools/tests/schedule-fill-w2-bilibili-article.test.mjs` 按新假 DOM 重写（5/5 通过）。
- 2026-12-31 bilibili.article **live PASS**：真实 driver 的 `fillOpusSchedule` 回读 `2026-12-31 07:17` == 目标，页面开关保持勾选（留在定时态），随后恢复「立即发布」并关空间。证据 `w2/live-bilibili-article.json`。
- 2026-12-31 知乎（zhihu.pin）取证：弹窗「确认」后「发布设置」浮层**整体卸载**（定时开关那行 `div.css-1er8cjk / input.css-1i5t6yb` 从 DOM 消失）→ 上一轮 `schedule_toggle_unchecked_after_confirm` 的真因。**重开「发布设置」后**才看得到真实状态：`input.checked=true` + 「定时发布」按钮文本变成 `定时发布 2026-12-31 07:25`。证据 `w2/probe-zhihu-pin.json` / `w2/probe-zhihu-pin2.json`。
- 2026-12-31 修知乎：`lib/form-controls.mjs` 的 `fillZhihuSchedule` 成功判据改为**真实状态承载**（开关勾选 / 页面出现所选时刻），并新增 `reopenZhihuSettings()`（确认后浮层被卸载 → 重开浮层再读回）；删掉弱证据 `modal_pickers`（仅弹窗自身回读不算数）。三个知乎测试 + 假 DOM helper（`schedule-fill-fake.mjs`）同步适配，12/12 通过。
- 2026-12-31 zhihu.pin **live PASS**：proof=toggle_checked、reopened=true、pageStamp=`2026-12-31 07:27`，独立复核 `inputChecked=true` / 「定时发布 2026-12-31 07:27」。证据 `w2/live-zhihu-pin.json`。
- 2026-12-31 zhihu.article **live PASS**（真实 driver 跑通）：定时已填入并回读 `2026-12-31 07:29`，停在「发布」前交人工（handOff）。证据 `w2/../bundles/zhihu-article/.ego-out/zhihu-article.attempt1.receipt.json`（temp）。
- 2026-12-31 环境坑（重要）：ego TaskSpace 窗口默认 **隐藏** → 页面不渲染帧 → `page.screenshot` 必挂 15s（两路都挂），B站**视频上传也会静默丢弃**（上传后 20s 无表单/无转码态）。处置：跑填单期间用宿主 PowerShell 反复 `ShowWindow+BringWindowToTop+SetForegroundWindow+WScript.Shell.AppActivate` 把该空间窗口顶到前台（%TEMP%\pk27w2\keep-visible.ps1），上传即可进行。**截图仍不可用**（本轮所有目标的截图证据缺失，用 DOM/回读 JSON 替代）。
- 2026-12-31 bilibili.video：DOM 取证（`w2/` 里的 diagDom 落日志）发现「定时发布」开关在视口**下方**（y≈1090 > 视口 1065）→ 点击落空 → `.time-picker` 不出现 → `schedule_picker_not_ready`。修 `platforms/bilibili.mjs`：量开关前先 `scrollIntoView({block:'center'})`（fill + verify 两处）；再补「日历里日期已是目标值就不点日格」+ 日格禁用判定放宽 + 失败时把 DOM 现状落日志。上传仍受环境静默丢弃影响，重试中。

- 2026-12-31 B站视频（bilibili.video）时刻面板取证（diagDom 落日志）：面板**不是** bcc-select 下拉，而是 `span.time-picker-panel-select-item` **两列** —— 小时列 24 项 00..23（class 含 `time-select-disabled` 的不可选、`time-selected` 为当前值）+ 分钟列 12 项 `00,05,…,55`（**平台只有 5 分钟粒度**）；面板顶部还有 `p.time-picker-show` 显示当前时刻。据此把 `fillBilibiliVideoSchedule` 的时/分选点重写为「按 x 坐标聚类分列 → 点小时列 → 重读面板 → 点分钟列」。
- 2026-12-31 修 bilibili.video：① 量开关/日格坐标前先 `scrollIntoView({block:'center'})`（开关在视口下方会点空）；② 日历按「月份头文本 + 图标翻月 + 日格 class」重写，并加「目标日期已是面板当前值就不点日格」；③ 分钟**非 5 整倍时向下吸附**到最近的 5 分钟槽（吸附后距今不足 6 分钟则向上取整，保 ≥5 分钟提前量）并显式告警；④ 失败时把 DOM 现状分片落日志（原先 4000 字截断导致证据丢失）。
- 2026-12-31 bilibili.video **live PASS**：真实 driver 跑通，回执 `schedule_at` expected=actual=`2026-12-31 08:05`、`schedule_set=true`、`handoff=true`；收空间前读到定时态快照（开关 active=true、date-show=[2026-12-31, 08:05]）。证据 `w2/live-bilibili-video.json` + `w2/live-bilibili-video.receipt.json`。
- 2026-12-31 zhihu.video **live PASS**：第 1 次即跑通，回执 `schedule_at` expected=actual=`2026-12-31 08:05`、`schedule_set=true`；驱动自报「重开发布设置后定时开关读回勾选（两个信号都读到）」。证据 `w2/live-zhihu-video.json` + `w2/live-zhihu-video.receipt.json`。
- 2026-12-31 zhihu.article **live 复跑 PASS**（验证修完的知乎共用判据在专栏线同样成立）：回执 `schedule_at` expected=actual=`2026-12-31 08:05`、`schedule_set=true`。证据 `w2/live-zhihu-article.receipt.json`。
- 2026-12-31 wechat.newspic **只读补探定案 = absent**：从公众号首页「新的创作→贴图」进入编辑器（新开标签页 `appmsg_edit_v2?type=77&createType=8`），全页 DOM 无「定时/定时发布/发布时间/定时群发」任何控件或文案，按钮只有 文档导入/本地上传/从图片库选择/微信扫码上传/AI 配图/文字海报/生成海报/用文字发表/添加图片发表/继续保存 → 公众号图片消息只能立即发表。schema 由 `unprobed` → `absent`。证据 `w2/probe-wechat.newspic.json`（已脱敏：token/账号名）。
- 2026-12-31 schema 同步：`schemas/targets/bilibili.video.json` 的 `schedule_window.step_minutes` 1 → **5**（附 live 取证说明）；`schemas/targets/wechat.newspic.json` 的 `fields.schedule_at.status` 与目标级 `schedule_support.status` → **absent**（附编辑器 DOM 取证）。随后 `node 06_tools/sync-publish-kit.mjs` 导出 128 文件 + 重生成能力矩阵（❓=0，无漂移）。
- 2026-12-31 门禁全绿：外层 `run-all.mjs` **68/68**；嵌套 `tests/run-all.mjs` **16/16**；`gen-capability-matrix.mjs --check` / `--check-readme README.md` / `--check-prep upstream-prep.md` 全 ✅；`secret-scanner.mjs --dir .` 0 命中/196 文件；`sync-publish-kit.mjs --check` 128 文件无漂移。
- 2026-12-31 收尾：本轮 + 上轮残留的 EgoLite 空间全部用 `takeOverTaskSpace` + `task.finish({keep:[]})` 关掉；owner 空间（id 0 / id 33）与用户自有空间（id 60，`ownership=user`）未碰。一次性脚本仍只在 `%TEMP%\pk27w2\`，未入库。
