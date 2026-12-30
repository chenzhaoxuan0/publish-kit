# toutiao.post · 定时能力只读探查结论

| 项 | 值 |
|---|---|
| 结论 | **absent（页面无定时控件）** |
| 探查页面 | mp.toutiao.com/profile_v4/weitoutiao/publish |
| 截图 | probe-toutiao.post.png |

## 结论依据

- 可见 DOM 无任何「定时/预约/发布时间/延迟发布」控件（发文助手/声明首发/添加位置/作品声明/存草稿）
- 探查方式：只读（只 goto + dump DOM + 截图，**未点击任何控件**，未填任何字段，未提交任何内容）。
- 落地位置：schema 的 `fields.schedule_at` 与目标级 `schedule_support`（status + reason）。
- 该目标设置 `schedule_at` 会在离线阶段直接失败：`SCHEDULE_UNSUPPORTED`（消息带原因）。
