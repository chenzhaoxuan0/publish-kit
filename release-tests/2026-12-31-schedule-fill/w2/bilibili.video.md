# bilibili.video · v2.7.0 定时发布「真填写」证据

| 项 | 值 |
|---|---|
| 定时窗口 | 5 分钟 ~ 15 天 |
| 依据 | page_copy（页面文案 + 实测；.time-container .switch-container + .time-picker） |
| 实现 | platforms/bilibili.mjs → fillBilibiliSchedule（开定时开关 → 设日期时间 → 回读 → 留在定时态） |
| 单测 | 06_tools/tests/schedule-fill-w2-bilibili-video.test.mjs |
| live | **pending** |

## 说明

- 本轮未跑 live：需先上传视频才渲染「基本设置」；剩余额度留给其他目标与交付。
- 红线自检：该目标流程里**没有**点击发布 / 定时发布（最终提交）/ 群发 / 发表 / 发送 / Post / Schedule（最终）的代码路径；终点是留在表单上的定时态（x.post 的 composer 按钮变「Schedule」但绝不点它）。
- 离线门禁：validate / doctor / submit --dry-run 会按 SSOT 的 schedule_window 提前失败（SCHEDULE_FORMAT_INVALID / SCHEDULE_TOO_SOON / SCHEDULE_TOO_FAR / SCHEDULE_UNSUPPORTED）。
