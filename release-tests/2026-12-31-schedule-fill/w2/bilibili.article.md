# bilibili.article · v2.7.0 定时发布「真填写」证据

| 项 | 值 |
|---|---|
| 定时窗口 | 2 小时 ~ 7 天 |
| 依据 | page_copy（switch + date-time-picker） |
| 实现 | platforms/bilibili-opus.mjs → fillOpusSchedule（原生 input setter 优先；失败回退 clickVerified 选值） |
| 单测 | 06_tools/tests/schedule-fill-w2-bilibili-article.test.mjs |
| live | **FAIL** |

## 说明

- live 已跑：schedule_at 报 schedule_date_pick_failed —— div.date-time-picker 的 .date-input 不是 INPUT，原生 setter 路径不可用；回退路径打开面板后按「整日期文本」找不到选项（日历格只显示日号）。需一次 DOM 探针拿到面板结构再改（年/月/日选择器或日历格）。
- 红线自检：该目标流程里**没有**点击发布 / 定时发布（最终提交）/ 群发 / 发表 / 发送 / Post / Schedule（最终）的代码路径；终点是留在表单上的定时态（x.post 的 composer 按钮变「Schedule」但绝不点它）。
- 离线门禁：validate / doctor / submit --dry-run 会按 SSOT 的 schedule_window 提前失败（SCHEDULE_FORMAT_INVALID / SCHEDULE_TOO_SOON / SCHEDULE_TOO_FAR / SCHEDULE_UNSUPPORTED）。
