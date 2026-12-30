# publish-kit v2.7.0 · W2 定时发布「真填写」汇总

> 2026-12-31｜worktree `pk27-schedule-b`｜外层 operation 分支 `chenzhaoxuan0/pk27-schedule-b` + 嵌套仓 `06_tools/publish-kit`（分支 `pk27-schedule-b`）｜**不合并不 push**

## 1. 契约形状

| 形状 | 位置 | 说明 |
|---|---|---|
| `fields.schedule_at` 的值 | 目标 schema | 具体时刻字符串（ISO-8601 带时区 / `YYYY-MM-DD HH:MM` 按 Asia/Shanghai）→ **真填写**；`true` / `readonly_verify` / `verified_readonly` → 旧版**只读校验**；`false` / 缺省 → **skip-unset** |
| `schedule_window` | `fields.schedule_at.schedule_window` | `min_ahead_minutes` / `max_ahead_minutes` / `step_minutes` / `evidence`(page_copy｜probed｜docs｜unprobed) / `note` |
| `schedule_support` | 目标级（与 `fields` 同级） | `status` ∈ supported｜unsupported｜absent｜forbidden｜unprobed + `reason` |
| 错误码 | `lib/schedule-window.mjs`（纯函数，validator 与驱动共用） | `SCHEDULE_FORMAT_INVALID` / `SCHEDULE_TOO_SOON` / `SCHEDULE_TOO_FAR` / `SCHEDULE_UNSUPPORTED` |
| 回执状态 | `lib/driver-contract.mjs` + `lib/slot-report.mjs` | 真填写 = `applied` + `schedule_set:true`（actual 是页面回读值）；只读校验 = **`verified_readonly` 桶 + `schedule_set:false`**；失败 = `failed` + `scheduleFailed:true`（**不降级为立即发布**） |

## 2. 目标与最终 live 状态（本轮实测）

| 目标 | 窗口 min ~ max | 粒度 | 实现 | live 结果 | 回读值 | 证据 |
|---|---|---|---|---|---|---|
| `bilibili.article` | 2 小时 ~ 7 天 | 1 分钟 | `platforms/bilibili-opus.mjs` → `fillOpusSchedule` | ✅ **PASS** | `2026-12-31 07:17` | `w2/live-bilibili-article.json`、`w2/live-bilibili-article.log` |
| `bilibili.video` | 5 分钟 ~ 15 天 | **5 分钟** | `platforms/bilibili.mjs` → `fillBilibiliVideoSchedule` | ✅ **PASS** | `2026-12-31 08:05` | `w2/live-bilibili-video.json`、`w2/live-bilibili-video.receipt.json` |
| `zhihu.article` | 30 分钟 ~ 48 小时 | 1 分钟 | `lib/form-controls.mjs` → `fillZhihuSchedule` | ✅ **PASS** | `2026-12-31 08:05` | `w2/live-zhihu-article.receipt.json` |
| `zhihu.pin` | 30 分钟 ~ 48 小时 | 1 分钟 | 同上（共用弹窗） | ✅ **PASS** | `2026-12-31 07:27` | `w2/live-zhihu-pin.json`、`w2/live-zhihu-pin.log` |
| `zhihu.video` | 30 分钟 ~ 48 小时 | 1 分钟 | 同上（共用弹窗） | ✅ **PASS** | `2026-12-31 08:05` | `w2/live-zhihu-video.json`、`w2/live-zhihu-video.receipt.json` |
| `x.post` | 5 分钟 ~ 1 年 | 1 分钟 | `platforms/x-post-browser.mjs` → `fillXSchedule` | ✅ **PASS**（上轮） | `2027-01-05 10:15` | 上轮证据 |
| `youtube.video` | 15 分钟 ~ 1 年 | 1 分钟 | `schedule_at` = `publish_at` 别名（API 仍发 `status.publishAt`） | ➖ 按 spec 不真上传 | — | — |
| `wechat.newspic` | — | — | 无（平台无控件） | ❌ **absent**（只读补探） | — | `w2/probe-wechat.newspic.json` |

> 5 个「真填写」目标全部 live PASS：**回读值 == 目标值**，全部停在**发布按钮之前**交人工，回执 `status=ready` / `schedule_set=true` / `handoff=true`。

## 3. 本轮修复（3 个真实缺陷）

### 3.1 `bilibili.article`：`schedule_date_pick_failed` → PASS

DOM 取证（`w2/bilibili-article-probe*.json`）确认真实结构：
`div.date-time-picker` → `div.date-input`（**不是 INPUT**，是可点 div）→ 点开 `div.calendar-popup`（表头 `div.current-month`「2026年 12月」+ `svg.nav-icon` 翻月 + `div.calendar-grid > div.date-cell`（文本只有日号，class 带 disabled/other-month/today））；时间侧 `div.time-input` → `div.time-popup > div.time-columns > div.time-column`（24 个 `.time-item` 时 / 60 个 `.time-item` 分）+ `button.confirm-button`「确定」。

改法：`fillOpusSchedule` 按真实结构重写（翻月→点日格→选时分→点「确定」写回→回读 `.date-input-text` + `.time-input-text`），删掉已证伪的「原生 input setter」路径，补 `sleep` 导入。

### 3.2 `zhihu.*`：`schedule_toggle_unchecked_after_confirm` → PASS

取证（`w2/probe-zhihu-pin*.json`）：弹窗「确认」后**「发布设置」浮层整体卸载**，定时开关那行从 DOM 消失 → 上一轮「确认后开关读回未勾选」的真因。**重开「发布设置」后**才看得到真实状态：`input.checked=true` + 按钮文本变成「定时发布 2026-12-31 07:25」。

改法：`lib/form-controls.mjs` 的 `fillZhihuSchedule` 成功判据改为**真实状态承载**（重开浮层后读 `input.checked` **或** 页面所选时刻文本，两处都读不到 → 如实 `failed` + `schedule_not_proved_after_confirm`）；新增 `reopenZhihuSettings()`；**删掉弱证据 `modal_pickers`**（仅弹窗自身回读不算「已定时」）。知乎三条线（article/pin/video）共用这套判据，全部 live PASS。

### 3.3 `bilibili.video`：`schedule_picker_not_ready` / `schedule_date_pick_failed` / `schedule_minute_pick_failed` → PASS

三次真实缺陷，逐个取证修掉：

1. **开关在视口下方**（y≈1090 > 视口 1065）→ 点击落空 → `.time-picker` 不出现。修：量坐标前先 `scrollIntoView({block:'center'})`。
2. **日历翻月/选日**：按真实结构重写（月份头文本「2026年12月」+ 图标翻月 + 日格 class 判定），并加「目标日期已是面板当前值就不点日格」。
3. **时刻面板不是 `bcc-select`**：取证（`span.time-picker-panel-select-item`）显示面板是**两列**——小时列 24 项 `00..23`（class 含 `time-select-disabled` 的不可选）、分钟列 12 项 `00,05,…,55`。改法：按 x 坐标聚类分列 → 点小时列的目标小时 → 重读面板 → 点分钟列的目标分钟。
4. **分钟只有 5 分钟粒度**（平台根本无法表达非 5 整倍的分钟）→ 驱动**向下吸附**到最近的 5 分钟槽（吸附后距今不足 6 分钟则向上取整，保 ≥5 分钟提前量）并**显式告警**；schema `schedule_window.step_minutes` 同步改为 `5`。

## 4. 只读探查结论（任务 C，本轮补探）

| 目标 | 结论 | 依据 |
|---|---|---|
| `toutiao.post` | ❌ absent（页面无定时控件） | 2026-12-31 只读 dump：可见 DOM 无「定时/预约/发布时间/延迟发布」控件 |
| `weibo.article` | ❌ absent（页面无定时控件） | 只读 dump：发布设置/封面/专栏/其他设置等无定时控件 |
| `weibo.video` | ❌ absent（入口页无控件） | 入口页只渲染上传区；微博定时为 VIP 皇冠门控（`weibo.post` R17-B 已证） |
| `wechat.newspic` | ❌ **absent**（本轮补探定案） | 已进入「新的创作→贴图」编辑器（`appmsg_edit_v2?type=77&createType=8`）：全页 DOM 无「定时/定时发布/发布时间/定时群发」任何控件或文案；编辑器按钮只有 文档导入 / 本地上传 / 从图片库选择 / 微信扫码上传 / AI 配图 / 文字海报 / 生成海报 / 用文字发表 / 添加图片发表 / 继续保存 → 公众号图片消息（贴图）**只能立即发表**。schema 由 `unprobed` → `absent` |
| `wechat.article` | ❌ unsupported | 定时发表位于 `#js_send` 发表流程内（红线后），不探不点 |
| `weibo.post` | ❌ unsupported | 定时微博 VIP 皇冠门控 |
| `xiaohongshu.*` | 🚫 forbidden | 红线：零自动化、零 HTTP |

## 5. 门禁（本轮全绿）

| 门禁 | 结果 |
|---|---|
| `node 06_tools/tests/run-all.mjs`（外层 68 套） | ✅ 68/68 |
| `node 06_tools/publish-kit/tests/run-all.mjs`（嵌套 16 套） | ✅ 16/16 |
| `node core/gen-capability-matrix.mjs --check` | ✅ 22 活跃 + 0 待建；❓=0 |
| `node core/gen-capability-matrix.mjs --check-readme README.md` | ✅ |
| `node core/gen-capability-matrix.mjs --check-prep skills/publish-kit/references/upstream-prep.md` | ✅ |
| `node core/lib/secret-scanner.mjs --dir .`（脱敏） | ✅ 0 命中 / 196 文件 |
| `node 06_tools/sync-publish-kit.mjs --check` | ✅ 128 文件（无漂移） |

## 6. 提交

- 外层 operation 仓（本分支 `chenzhaoxuan0/pk27-schedule-b`，**不 push**）：上轮 `13a1360` → `b2ed1ca` → `4c41974` → `1683cb1` → `26c5b7c` → `3aebb55` → `d849123` → `4a698c5` → `b7b2e42`；**本轮** `91255c7`（B站视频定时真填写 + 知乎判据改真实状态承载）→ `aea6c25`（知乎/B站定时回读单测适配真实 DOM）→ `c4d41ad`（schema：bilibili.video 分钟粒度 5 分钟 + wechat.newspic absent）。
- 嵌套仓 `06_tools/publish-kit`（分支 `pk27-schedule-b`）：上轮 `0003586` → `7c25dea`；**本轮** `a05abb3`（代码 + schema 导出）→ `d1280b1`（live 证据 + w2-SUMMARY + NOTES）。

## 7. 开放问题 / 环境限制（如实记录）

1. **截图证据缺失（环境限制，非代码问题）**：ego TaskSpace 窗口默认隐藏 → 页面不渲染帧 → `page.screenshot` 与 CDP `Page.captureScreenshot` 两条路都必挂 15s；`Page.bringToFront` / `Target.activateTarget` / `Emulation.setFocusEmulationEnabled` / 宿主 `ShowWindow+SetForegroundWindow` 均无效（CopyFromScreen 抓到黑屏）。**本轮所有目标的截图缺失，改用 DOM 现状 dump + 回执 actual 值作证据**。
2. **B站视频上传静默丢弃（约 2/3 概率）**：上传后 20s 内既无表单也无转码态。处置：填单期间用宿主 PowerShell 反复 `ShowWindow+BringWindowToTop+SetForegroundWindow+AppActivate` 把空间窗口顶到前台（`%TEMP%\pk27w2\keep-visible.ps1`），上传即可进行；同一目标重试即恢复（本轮 `bilibili.video` 第 2 次、`zhihu.video` 第 1 次、`zhihu.article` 第 1 次成功）。
3. **「恢复立即发布」的落地方式**：知乎两轮（article/video）里恢复动作未能执行——`zhihu.video` 那轮恢复脚本读到的页面已非上传表单（`hasScheduledRow=false`），`bilibili.video` 那轮是**截图尝试把受管页 p1 搞掉**导致恢复点击无处可点。两者都**关掉了整个空间**（`task.finish({keep:[]})`），未提交过的草稿连同页面一并丢弃 → **不存在任何已排期的投稿**；`bilibili.article` / `zhihu.pin` 两轮则实测完成了恢复。
4. **`bilibili.video` 分钟粒度 5 分钟**：非 5 整倍的请求分钟会被吸附（向下，必要时向上）并告警，schema `step_minutes=5` 已同步。调用方应直接给 5 分钟边界的时刻。
5. **`zhihu.*` 的成功判据依赖「重开发布设置浮层」**：知乎在弹窗确认后卸载浮层，判据必须落在**真实状态承载**（`input.checked` 或页面时刻文本）上；只读弹窗自身控件不算数。

## 8. 红线自检

- 本轮**没有**任何代码路径点击发布 / 定时发布（最终提交）/ 群发 / 发表 / 发送 / Post / Schedule（最终）。
- 没有自动登录 / 扫码 / 验证码 / 2FA（登录态有效，直接复用）。
- 小红书零触碰；商业 / 付费开关零触碰；operation 主检出目录只读（仅读取其 gitignored 的 `config.yaml` 以补齐 worktree 环境，未做任何写入）。
- 未 push、未合并主干、未改生产台账。
- 实测产生的 EgoLite 空间（16 个历史 + 本轮全部）已用官方 `takeOverTaskSpace` + `task.finish({keep:[]})` 收掉；owner 空间（id 0 与 id 33）未碰，用户自有空间（id 60 `ownership=user`）未碰。
- 一次性脚本（runner / keeper / 探针 / bundle 构造）全部留在 `%TEMP%\pk27w2\`，**未入库**。
