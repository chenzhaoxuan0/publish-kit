# toutiao.video · 定时发布「真填写」（v2.7.0 W1-②）

## 1. 平台窗口（取证）

**页面文案原文**（2026-12-30 live 只读探针，`w1/_probes/probe-toutiao-video.json` → `modalTree` / `copy`）：

> 请选择当前时间后 2小时 至 7天 进行定时发布

| 项 | 值 | 依据 |
|---|---|---|
| min_ahead_minutes | 120（2 小时） | 页面文案原文「2小时」 |
| max_ahead_minutes | 10080（7 天） | 页面文案原文「7天」；日期下拉实测恒为 8 项（今天 … 今天+7 天：12月31日 / 01月01日 … 01月07日）→ 与文案互证 |
| step_minutes | 1 | 分钟下拉 60 项 |
| evidence | `page_copy` | 文案原文，非推测 |

## 2. DOM 要点（实测）

- 入口：底部 `button.action-footer-btn.timer`（文案「定时发布」）
- 弹窗：`.byte-modal.common-timing-picker.video-publish-timer-picker`
  - 说明文案：`.description` =「请选择当前时间后 2小时 至 7天 进行定时发布」
  - 三个 byte-select：`.day-select`（「12月31日」）/ `.hour-select`（「15」）/ `.minute-select`（「23」）
  - 实时回显：`span.timer-time` =「2026-12-31 15:23」；弹窗灰字「本文将于北京时间 2026-12-31 15:23 发布」
- 页面底部另有独立红色 `发布`（byte-btn-primary）= 真正的提交入口（截图 `shots/toutiao-video-02-modal.png`）

## 3. 「选择器内确认」证据与红线判定

弹窗主按钮文案 =「定时发布」，与红线动词同义；页面另有独立红色「发布」入口，
但**证据不足以断定**弹窗主按钮只「把时间应用到表单」而非「按该时间提交」。
→ 按红线**不点**弹窗主按钮（与文章线「预览并定时发布」同口径）；
bot 只把日/时/分**选进定时控件**并回读一致，弹窗留在页面上交人工点确认。

单测哨兵：假 page 里弹窗主按钮与页面「发布」各带一个 onClick 计数器，
断言两个计数器都为 0（`schedule-fill-w1-toutiao-video.test.mjs`）。

## 4. 实现

- 新建 `.agents/skills/ego-publish/lib/toutiao-schedule.mjs`
  - `TOUTIAO_SCHEDULE_WINDOW = { minAheadMin: 120, maxAheadMin: 10080 }`
  - `fillToutiaoSchedule(page, spec, { kind:'video'|'article', … })`
    → resolve（守窗，越界抛 `schedule_too_soon` / `schedule_too_far`）→ 开弹窗
    → 选日（"MM月DD日"）/ 时 / 分（滚进视口后量坐标再点）→ 回读 `span.timer-time` → 比对
  - 失败一律 `ok:false + code`，**绝不降级为立即发布**
- 驱动 `platforms/toutiao-video.mjs`：三分支（FILL 真填写 / READONLY 旧只读校验 / SKIP 零触碰），
  定时步骤挪到「合集」之后（弹窗会挡住后面的点击）
- schema `schemas/targets/toutiao.video.json`：`fields.schedule_at.schedule_window` + `page_controls[].schedule_at`

## 5. 单测

`06_tools/tests/schedule-fill-w1-toutiao-video.test.mjs` —— 11 个（三分支 / 窗口边界 min-1·min·max·max+1 /
格式解析 / 真填写+回读 / 绝不点确认与发布 / 越界零点击 / 回读不一致 / 选项不存在 / 平台改版 / 驱动接线 / schema 落库）。

## 6. live 实测

见 `w1-SUMMARY.md`。
