# shipinhao.video · 定时发表「真填写」（v2.7.0 W1-③）

## 1. 平台窗口（取证：控件约束，**无页面文案**）

2026-12-31 live 只读探针 `w1/_probes/probe-shipinhao-panel.json`：

| 项 | 值 | 依据 |
|---|---|---|
| min_ahead_minutes | 60 | 平台硬约束实测 = **不能选过去**（日历禁过去日；小时列禁 < 当前小时：04:38 时 00/01/02/03 被禁）；平台**预填默认 = 现在 +2h 向上取整到整点**（04:38 → 07:00）→ 取 1 小时为实用下界 |
| max_ahead_minutes | 43200（30 天） | 日历**只能往后翻一个月**（2026-12 → 2027-01 后「下一月」按钮消失，`navCls` 变 null）；下个月整月可选（usable 31/31）→ 30 天落在实测可达范围内 |
| step_minutes | 1 | 时/分两列，分钟 60 项 |
| evidence | `probed` | 页面没有任何「定时发表范围」文案（`copy` 里只有「使用定时发表将无法保存草稿…」等） |

## 2. DOM 要点（实测，wujie shadowRoot 内）

- `.post-time-wrap label.weui-desktop-form__check-label`：`input[value="1"]`=定时 / `input[value="0"]`=不定时
- `input.weui-desktop-form__input[placeholder="请选择发表时间"]` —— **只读**显示，值 "YYYY-MM-DD HH:MM"
- `.weui-desktop-picker__panel`（`…panel_day …panel-bottom`）
  - 头部：`.weui-desktop-picker__panel__label`（「2026年」「12月」）+ `button.weui-desktop-btn__icon__left/__right`（翻月）
  - 日格：`<a>` —— `faded`=别月、`disabled`=过去、`current`=今天
  - 底部 `dl.weui-desktop-picker__time`：`input.weui-desktop-form__input`（type=text，值 "07:00"，可写）
    + `i.weui-desktop-icon__time`（时钟图标 = 展开时/分两列）
    + `dd.weui-desktop-picker__dd__time` → `ol.weui-desktop-picker__time__hour`（24 li）/ `ol.weui-desktop-picker__time__minute`（60 li）
- ⚠ **Escape 无效**（只能点「不定时」label 复原）→ `restoreShipinhaoImmediate()` 走 label 路径

## 3. 红线判定

视频号的「定时」是 radio 态，**没有额外的确认按钮** → bot 填完即「定时态」已生效，
终点停在页面「**发表**」按钮前（截图 `shots/shipinhao-03-panel.png` 可见橙色「发表」）。
bot 绝不点「发表」（单测哨兵：假 page 的「发表」按钮带 onClick 计数器，断言为 0）。

## 4. 实现

- 新建 `.agents/skills/ego-publish/lib/shipinhao-schedule.mjs`
  - `SHIPINHAO_SCHEDULE_WINDOW = { minAheadMin: 60, maxAheadMin: 43200 }`
  - `fillShipinhaoSchedule(page, spec, …)`：切「定时」→ 开日历 → 翻到目标年月 → 点日格
    → 点时钟展开时/分 → 点时 → 点分（→ 回读主输入框比对）
    → 失败 `ok:false + code`（**绝不降级为「不定时」**）
  - `restoreShipinhaoImmediate(page)`：点「不定时」label 复原（live 测完用）
- 驱动 `platforms/shipinhao.mjs`：三分支；旧只读校验保留兼容
- schema `schemas/targets/shipinhao.video.json`：`fields.schedule_at.schedule_window` + `page_controls[].schedule_at`

## 5. 单测

`06_tools/tests/schedule-fill-w1-shipinhao-video.test.mjs` —— 11 个。

## 6. live 实测（2026-12-31 05:0x，ego lite review 模式）

- 投递单：`live-shipinhao-video.json`（单目标，视频 `fixtures/probe-4s.mp4` + 3:4 封面 `fixtures/cover-3x4.png`）
- `schedule_at` = `2026-12-31T20:00:00+08:00`
- **回执**：`schedule_at` expected `2026-12-31 20:00` / **actual `2026-12-31 20:00`**（一致）→ `filled`，无 failed 字段
- **页面实测**（DOM 快照，wujie shadowRoot 内，space 103）：

  ```
  定时发表 不定时 定时 发表时间 2026年 12月 … 29 30 1 2 … 31 1 2 … 9 时间 时 分 00 0…
  radio 定时(value=1)   checked = true      ← 留在「定时」态
  radio 不定时(value=0) checked = false
  input[placeholder="请选择发表时间"] value = 2026-12-31 20:00  （可见）
  ```

- 终点：停在页面**「发表」按钮前**（橙色「发表」未被点击）
- 收尾：抓完证据即关空间（不留「定时」稿）
- ⚠ 本轮截图同样超时（环境级），证据用 DOM 快照 + 回执
