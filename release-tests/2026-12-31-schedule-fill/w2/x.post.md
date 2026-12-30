# x.post · v2.7.0 定时发布「真填写」证据

| 项 | 值 |
|---|---|
| 定时窗口 | 5 分钟 ~ 1 年 |
| 依据 | docs（X 官方文档：只能排未来时刻；本轮未 live 复核窗口，x.com 需本地代理） |
| 实现 | platforms/x-post-browser.mjs → fillXSchedule（安排表 dialog → 日期/时间 → scheduledConfirmationPrimaryAction 只写回 composer → 回读 composer「Schedule」） |
| 单测 | 06_tools/tests/schedule-fill-w2-x-post.test.mjs |
| live | **PASS** |

## 说明

- live 已跑：schedule_at applied，expected=2027-01-05 10:15 / actual=2027-01-05 10:15（页面回读一致）；其余字段（body 121 字符）已填；**最终 Post/Schedule 按钮零点击**。
- 红线自检：该目标流程里**没有**点击发布 / 定时发布（最终提交）/ 群发 / 发表 / 发送 / Post / Schedule（最终）的代码路径；终点是留在表单上的定时态（x.post 的 composer 按钮变「Schedule」但绝不点它）。
- 离线门禁：validate / doctor / submit --dry-run 会按 SSOT 的 schedule_window 提前失败（SCHEDULE_FORMAT_INVALID / SCHEDULE_TOO_SOON / SCHEDULE_TOO_FAR / SCHEDULE_UNSUPPORTED）。
