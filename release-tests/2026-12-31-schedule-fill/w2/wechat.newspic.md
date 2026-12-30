# wechat.newspic · 定时能力只读探查结论

| 项 | 值 |
|---|---|
| 结论 | **unprobed（未确认）** |
| 探查页面 | mp.weixin.qq.com |
| 截图 | probe-wechat.newspic.png |

## 结论依据

- 只读探查只到公众号首页（贴图编辑器需从「新的创作→贴图」进入，本轮未进入）→ 贴图编辑器内是否有定时控件未确认
- 探查方式：只读（只 goto + dump DOM + 截图，**未点击任何控件**，未填任何字段，未提交任何内容）。
- 落地位置：schema 的 `fields.schedule_at` 与目标级 `schedule_support`（status + reason）。
- 该目标设置 `schedule_at` 会在离线阶段直接失败：`SCHEDULE_UNSUPPORTED`（消息带原因）。
