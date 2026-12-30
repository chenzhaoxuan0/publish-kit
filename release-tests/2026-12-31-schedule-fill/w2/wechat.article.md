# wechat.article · 定时能力只读探查结论

| 项 | 值 |
|---|---|
| 结论 | **unsupported（红线后）** |
| 探查页面 | mp.weixin.qq.com |
| 截图 | （沿用既有 R17-B 证据，无新截图） |

## 结论依据

- 定时发表位于 #js_send 发表流程内 —— 红线禁止点击发表，保持 unsupported，不探不点
- 探查方式：只读（只 goto + dump DOM + 截图，**未点击任何控件**，未填任何字段，未提交任何内容）。
- 落地位置：schema 的 `fields.schedule_at` 与目标级 `schedule_support`（status + reason）。
- 该目标设置 `schedule_at` 会在离线阶段直接失败：`SCHEDULE_UNSUPPORTED`（消息带原因）。
