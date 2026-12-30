# zhihu.pin · v2.7.0 定时发布「真填写」证据

| 项 | 值 |
|---|---|
| 定时窗口 | 30 分钟 ~ 48 小时 |
| 依据 | page_copy（与 zhihu.article 同一套弹窗） |
| 实现 | lib/form-controls.mjs → fillZhihuSchedule（共用） |
| 单测 | 06_tools/tests/schedule-fill-w2-zhihu-pin.test.mjs |
| live | **PARTIAL** |

## 说明

- live 已跑 2 次：标题/正文/2 图均已填并回读一致；schedule_at 两次都在「弹窗已确认并关闭」之后卡在页面级取证（reason：schedule_toggle_unchecked_after_confirm → 改成多信号后 schedule_not_proved_after_confirm）。驱动如实报 failed 且不降级为立即发布。
- 红线自检：该目标流程里**没有**点击发布 / 定时发布（最终提交）/ 群发 / 发表 / 发送 / Post / Schedule（最终）的代码路径；终点是留在表单上的定时态（x.post 的 composer 按钮变「Schedule」但绝不点它）。
- 离线门禁：validate / doctor / submit --dry-run 会按 SSOT 的 schedule_window 提前失败（SCHEDULE_FORMAT_INVALID / SCHEDULE_TOO_SOON / SCHEDULE_TOO_FAR / SCHEDULE_UNSUPPORTED）。
