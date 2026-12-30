# weibo.video · 定时能力只读探查结论

| 项 | 值 |
|---|---|
| 结论 | **absent（入口页无控件）** |
| 探查页面 | weibo.com/upload/channel |
| 截图 | probe-weibo.video.png |

## 结论依据

- 入口页只渲染上传区（发布设置面板需先上传视频才出现），未见定时控件；另：微博定时为 VIP 皇冠门控（weibo.post R17-B 只读确认）
- 探查方式：只读（只 goto + dump DOM + 截图，**未点击任何控件**，未填任何字段，未提交任何内容）。
- 落地位置：schema 的 `fields.schedule_at` 与目标级 `schedule_support`（status + reason）。
- 该目标设置 `schedule_at` 会在离线阶段直接失败：`SCHEDULE_UNSUPPORTED`（消息带原因）。
