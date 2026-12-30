# weibo.post · 定时能力只读探查结论

| 项 | 值 |
|---|---|
| 结论 | **unsupported（VIP 门控）** |
| 探查页面 | weibo.com/upload/channel |
| 截图 | （沿用既有 R17-B 证据，无新截图） |

## 结论依据

- 定时微博是 VIP 皇冠门控（R17-B 只读确认入口存在，普通账号不可用，未点击）
- 探查方式：只读（只 goto + dump DOM + 截图，**未点击任何控件**，未填任何字段，未提交任何内容）。
- 落地位置：schema 的 `fields.schedule_at` 与目标级 `schedule_support`（status + reason）。
- 该目标设置 `schedule_at` 会在离线阶段直接失败：`SCHEDULE_UNSUPPORTED`（消息带原因）。
