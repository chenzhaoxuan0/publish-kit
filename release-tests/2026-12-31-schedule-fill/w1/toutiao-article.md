# toutiao.article · 定时发布「真填写」（v2.7.0 W1-②）

## 1. 平台窗口（取证）

**页面文案原文**（2026-12-30 live 只读探针 `w1/_probes/probe-toutiao-article-2.json`）：

> 请选择当前时间后 2小时 至 7天 进行定时发布

| 项 | 值 | 依据 |
|---|---|---|
| min_ahead_minutes | 120 | 文案原文「2小时」 |
| max_ahead_minutes | 10080（7 天） | 文案原文「7天」；日期下拉实测 8 项（12月31日 … 01月07日） |
| step_minutes | 1 | 分钟下拉 60 项 |
| evidence | `page_copy` | 文案原文 |

## 2. DOM 要点（实测）

- 入口：底部按钮，文案**精确等于**「定时发布」（不是「预览并定时发布」）
- 弹窗：`.byte-modal.common-timing-picker`（文章线没有 `video-publish-timer-picker` 类）
  - 三个 byte-select 同视频线；回显 `span.publish-time` =「2027-01-05 20:30」
  - 弹窗主按钮 =「**预览并定时发布**」= 最终提交（截图 `shots/toutiao-article-05-picked.png`）
- ⚠ **封面门槛**：无封面时平台不放弹窗（`verifyToutiaoSchedule` 的「切无封面」绕行路径）。
  真填写要求**有封面**（live 实测用 `fixtures/cover-4x3.png`）。

## 3. 「选择器内确认」红线判定

弹窗主按钮「预览并定时发布」**就是最终提交**（预览 + 按定时发布）→ 红线**绝不点**。
bot 只把日/时/分选进定时控件并回读一致，弹窗留在页面上交人工点确认。

## 4. 实现

- 复用 `lib/toutiao-schedule.mjs`（`kind:'article'`）
- 驱动 `platforms/toutiao-article.mjs`：原「收到值就拒绝（schedule_needs_owner_decision）」分支
  改成三分支真填写；定时步骤挪到 `onAfterBody` **最后**（弹窗会挡住合集/声明的点击）
- schema `schemas/targets/toutiao.article.json`：`fields.schedule_at.schedule_window` + `page_controls[].schedule_at`

## 5. 单测

`06_tools/tests/schedule-fill-w1-toutiao-article.test.mjs` —— 11 个。

## 6. live 实测（2026-12-31 05:0x，ego lite review 模式）

- 投递单：`live-toutiao-article.json`（单目标，长文 `fixtures/article.md` + 单封面 `fixtures/cover-4x3.png` → `cover_mode=single`）
- `schedule_at` = `2026-12-31T20:00:00+08:00`
- **回执**：`schedule_at` expected `2026-12-31 20:00` / **actual `2026-12-31 20:00`**（一致）→ `filled`，无 failed 字段
- **页面实测**（DOM 快照，space 88）：

  ```
  定时发布 请选择当前时间后 2小时 至 7天 进行定时发布 12月31日 20 时 0 分 本文将于北京时间 2026-12-31 20:00 发布 取消预览并定时发布
  span.publish-time = 2026-12-31 20:00   day=12月31日 hour=20 minute=0   弹窗可见=true
  ```

- 弹窗两个按钮是「取消 / **预览并定时发布**」—— 后者**未点**（红线），人工点它即完成「预览并定时发布」
- 终点：仍停在定时弹窗里，页脚红色「预览并发布」入口未被点击
- 收尾：抓完证据即关空间 → 不留定时稿
- ⚠ 本轮截图同样超时（环境级），证据用 DOM 快照 + 回执
