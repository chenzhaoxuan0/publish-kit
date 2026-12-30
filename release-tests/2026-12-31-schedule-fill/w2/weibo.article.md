# weibo.article · 定时能力只读探查结论

| 项 | 值 |
|---|---|
| 结论 | **absent（页面无定时控件）** |
| 探查页面 | card.weibo.com/article/v5/editor#/draft |
| 截图 | probe-weibo.article.png |

## 结论依据

- 可见 DOM（发布设置/设置封面/专栏设置/其他设置/仅粉丝阅读全文/设置推荐文章/保存草稿/预览/下一步）无定时控件
- 探查方式：只读（只 goto + dump DOM + 截图，**未点击任何控件**，未填任何字段，未提交任何内容）。
- 落地位置：schema 的 `fields.schedule_at` 与目标级 `schedule_support`（status + reason）。
- 该目标设置 `schedule_at` 会在离线阶段直接失败：`SCHEDULE_UNSUPPORTED`（消息带原因）。
