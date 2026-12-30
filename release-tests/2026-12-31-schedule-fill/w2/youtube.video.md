# youtube.video · v2.7.0 定时发布「真填写」证据

| 项 | 值 |
|---|---|
| 定时窗口 | 15 分钟 ~ 1 年 |
| 依据 | docs（YouTube Data API status.publishAt 必须未来时刻） |
| 实现 | fields.schedule_at 作为 fields.publish_at 的别名（API 仍发 status.publishAt；review 强制 privacyStatus=private） |
| 单测 | 06_tools/tests/schedule-fill-w2-youtube-video.test.mjs |
| live | **n/a（按 spec 不真上传）** |

## 说明

- 真上传会消耗配额并在平台上真的排期 —— 按 spec 不做；以离线契约 + dry-run + 单测为准。
- 红线自检：该目标流程里**没有**点击发布 / 定时发布（最终提交）/ 群发 / 发表 / 发送 / Post / Schedule（最终）的代码路径；终点是留在表单上的定时态（x.post 的 composer 按钮变「Schedule」但绝不点它）。
- 离线门禁：validate / doctor / submit --dry-run 会按 SSOT 的 schedule_window 提前失败（SCHEDULE_FORMAT_INVALID / SCHEDULE_TOO_SOON / SCHEDULE_TOO_FAR / SCHEDULE_UNSUPPORTED）。
