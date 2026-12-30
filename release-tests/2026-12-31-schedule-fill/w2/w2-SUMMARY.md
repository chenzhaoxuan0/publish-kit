# publish-kit v2.7.0 · W2 定时发布「真填写」汇总

> 2026-12-31｜worktree `pk27-schedule-b`｜外层 operation 分支 `chenzhaoxuan0/pk27-schedule-b` + 嵌套仓 `06_tools/publish-kit`（分支 `pk27-schedule-b`）｜**不合并不 push**

## 1. 契约形状

| 形状 | 位置 | 说明 |
|---|---|---|
| `fields.schedule_at` 的值 | 目标 schema | 具体时刻字符串（ISO-8601 带时区 / `YYYY-MM-DD HH:MM` 按 Asia/Shanghai）→ **真填写**；`true` / `readonly_verify` / `verified_readonly` → 旧版**只读校验**；`false` / 缺省 → **skip-unset** |
| `schedule_window` | `fields.schedule_at.schedule_window` | `min_ahead_minutes` / `max_ahead_minutes` / `step_minutes` / `evidence`(page_copy｜probed｜docs｜unprobed) / `note` |
| `schedule_support` | 目标级（与 `fields` 同级） | `status` ∈ supported｜unsupported｜absent｜forbidden｜unprobed + `reason` |
| 错误码 | `lib/schedule-window.mjs`（纯函数，validator 与驱动共用） | `SCHEDULE_FORMAT_INVALID` / `SCHEDULE_TOO_SOON` / `SCHEDULE_TOO_FAR` / `SCHEDULE_UNSUPPORTED` |
| 回执状态 | `lib/driver-contract.mjs` + `lib/slot-report.mjs` | 真填写 = `applied` + `schedule_set:true`（actual 是页面回读值）；只读校验 = **`verified_readonly` 桶 + `schedule_set:false`**（旧版误记为 applied，v2.7.0 已修）；失败 = `failed` + `scheduleFailed:true`（不降级为立即发布） |

## 2. 7 个目标（任务 B）

| 目标 | 窗口 min ~ max | 依据 | 实现 | 单测 | live |
|---|---|---|---|---|---|
| `bilibili.video` | 5 分钟 ~ 15 天 | page_copy | ✅ `platforms/bilibili.mjs` → `fillBilibiliSchedule` | ✅ `schedule-fill-w2-bilibili-video.test.mjs` | ⏳ pending（需先上传视频） |
| `bilibili.article` | 2 小时 ~ 7 天 | page_copy | ✅ `platforms/bilibili-opus.mjs` → `fillOpusSchedule` | ✅ `schedule-fill-w2-bilibili-article.test.mjs` | ❌ FAIL（`schedule_date_pick_failed`） |
| `zhihu.article` | 30 分钟 ~ 48 小时 | page_copy | ✅ `lib/form-controls.mjs` → `fillZhihuSchedule` | ✅ `schedule-fill-w2-zhihu-article.test.mjs` | ⏳ pending |
| `zhihu.pin` | 30 分钟 ~ 48 小时 | page_copy | ✅ 同上（共用弹窗） | ✅ `schedule-fill-w2-zhihu-pin.test.mjs` | ⚠️ PARTIAL（页面级取证未取到） |
| `zhihu.video` | 30 分钟 ~ 48 小时 | page_copy | ✅ 同上（共用弹窗） | ✅ `schedule-fill-w2-zhihu-video.test.mjs` | ⏳ pending（需先上传视频） |
| `x.post` | 5 分钟 ~ 1 年 | docs | ✅ `platforms/x-post-browser.mjs` → `fillXSchedule` | ✅ `schedule-fill-w2-x-post.test.mjs` | ✅ **PASS**（回读一致） |
| `youtube.video` | 15 分钟 ~ 1 年 | docs | ✅ `schedule_at` = `publish_at` 别名（API 仍发 `status.publishAt`） | ✅ `schedule-fill-w2-youtube-video.test.mjs` | ➖ 按 spec 不真上传 |

### live 细节

- **x.post PASS**：回执 `HANDOFF_READY`（exit 0，19.8s），`schedule_at` applied，expected `2027-01-05 10:15` / actual `2027-01-05 10:15`；`body` 121 字符已填；**最终 Post / Schedule 按钮零点击**（composer 按钮变「Schedule」但绝不点它）。
- **zhihu.pin PARTIAL**：live 2 次，标题 / 正文 / 2 图均已填并回读一致；`schedule_at` 两次都在「弹窗已确认并关闭」之后卡在页面级取证 —— 第 1 次 reason `schedule_toggle_unchecked_after_confirm`，改成多信号读取后 reason `schedule_not_proved_after_confirm`。驱动如实报 `failed`、**不降级为立即发布**。下一步需要一次带 DOM 证据的复核（确认开关真实状态承载方式）。
- **bilibili.article FAIL**：reason `schedule_date_pick_failed` —— `div.date-time-picker` 的 `.date-input` 不是 `INPUT`（原生 setter 路径不可用），回退路径按「整日期文本」找不到选项（日历格只显示日号）。下一步需要一次 DOM 探针拿到面板结构（年/月/日选择器或日历格）再改。
- 其余目标的 live 属「需先上传素材 / 按 spec 不真上传」，标 pending 并写明原因。

## 3. 只读探查结论（任务 C）

| 目标 | 结论 | 依据 |
|---|---|---|
| `toutiao.post` | ❌ absent（页面无定时控件） | 2026-12-31 只读 dump：可见 DOM 无「定时/预约/发布时间/延迟发布」控件 |
| `weibo.article` | ❌ absent（页面无定时控件） | 只读 dump：发布设置/封面/专栏/其他设置等无定时控件 |
| `weibo.video` | ❌ absent（入口页无控件） | 入口页只渲染上传区；微博定时为 VIP 皇冠门控（`weibo.post` R17-B 已证） |
| `wechat.newspic` | ❓ unprobed | 只读探查只到公众号首页，贴图编辑器未进入 → 贴图编辑器内是否有定时控件未确认 |
| `wechat.article` | ❌ unsupported | 定时发表位于 `#js_send` 发表流程内（红线后），不探不点 |
| `weibo.post` | ❌ unsupported | 定时微博 VIP 皇冠门控 |
| `xiaohongshu.*` | 🚫 forbidden | 红线：零自动化、零 HTTP |

## 4. 门禁（全绿）

| 门禁 | 结果 |
|---|---|
| `node 06_tools/tests/run-all.mjs`（外层 68 套） | ✅ 68/68 |
| `node 06_tools/publish-kit/tests/run-all.mjs`（嵌套 16 套） | ✅ 16/16 |
| `node core/gen-capability-matrix.mjs --check` | ✅ |
| `node core/gen-capability-matrix.mjs --check-readme README.md` | ✅ |
| `node core/gen-capability-matrix.mjs --check-prep skills/publish-kit/references/upstream-prep.md` | ✅ |
| `node core/lib/secret-scanner.mjs --dir .`（脱敏） | ✅ 0 命中 |
| `node 06_tools/sync-publish-kit.mjs`（单向导出 + 漂移门禁） | ✅ 128 文件 |

## 5. 提交

- 外层 operation 仓（本分支 `chenzhaoxuan0/pk27-schedule-b`，**不 push**）：`13a1360` 契约层 → `b2ed1ca` B站 → `4c41974` 知乎 → `1683cb1` X → `26c5b7c` YouTube → `3aebb55` schema → `d849123` 既有测试适配 → `4a698c5` 知乎取证/B站 clickVerified/任务C 结论回填。
- 外层续作：`4a698c5`（知乎取证多信号 + B站 clickVerified + 任务C 结论回填）→ `b7b2e42`（字段级 status 回到 SSOT 词汇）。
- 嵌套仓 `06_tools/publish-kit`（分支 `pk27-schedule-b`）：`0003586` —— 代码导出 + README/CHANGELOG/SKILL/commands/example + 版本 2.7.0 + 本证据目录。

## 6. 红线自检

- 本轮**没有**任何代码路径点击发布 / 定时发布（最终提交）/ 群发 / 发表 / 发送 / Post / Schedule（最终）。
- 没有自动登录 / 扫码 / 验证码 / 2FA（登录态 9/9 有效，直接复用）。
- 小红书零触碰；商业 / 付费开关零触碰；operation 主检出目录只读（仅读取其 gitignored 的 `config.yaml` 以补齐 worktree 环境，未做任何写入）。
- 未 push、未合并主干、未改生产台账。
- 实测产生的 EgoLite 空间已收掉；owner 空间（id 0 与 id 33）未碰。
