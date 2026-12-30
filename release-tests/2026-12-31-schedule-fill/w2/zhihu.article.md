# zhihu.article · v2.7.0 定时发布「真填写」证据

| 项 | 值 |
|---|---|
| 定时窗口 | 30 分钟 ~ 48 小时 |
| 依据 | page_copy（弹窗「开启定时发布」日期/时/分控件） |
| 实现 | lib/form-controls.mjs → fillZhihuSchedule（三控件 → 弹窗「确认」只写回表单 → 回读） |
| 单测 | 06_tools/tests/schedule-fill-w2-zhihu-article.test.mjs |
| live | **pending** |

## 说明

- 与 zhihu.pin / zhihu.video 共用同一弹窗实现；本轮未单独跑 live。
- 红线自检：该目标流程里**没有**点击发布 / 定时发布（最终提交）/ 群发 / 发表 / 发送 / Post / Schedule（最终）的代码路径；终点是留在表单上的定时态（x.post 的 composer 按钮变「Schedule」但绝不点它）。
- 离线门禁：validate / doctor / submit --dry-run 会按 SSOT 的 schedule_window 提前失败（SCHEDULE_FORMAT_INVALID / SCHEDULE_TOO_SOON / SCHEDULE_TOO_FAR / SCHEDULE_UNSUPPORTED）。
