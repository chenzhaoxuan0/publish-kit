---
name: publish-kit
description: |
  单文件 publish.json v2 多平台自动填单工具（publish-kit v2.1.0，纯 ESM）。
  20 活跃 + 0 待建（17 自动 + 3 小红书人工），67.3% (144/214) 自动化覆盖率，?=0 / 275 控件；默认 --stateless 无状态直跑，停在发布按钮前交人点。
---

# publish-kit v2.1.0

> **单份 `publish.json` v2：有的就操作，没有的就跳过。** 默认 `--stateless`（无需 `config.yaml` 与 `assets.json`，支持内联 `fields.body`，零台账写入，禁用隐式 AI / 位置默认勾选），**绝不点击发布**。

## 常用命令

```bash
node bin/publish-kit.mjs schema list --json
node bin/publish-kit.mjs doctor --json
node bin/publish-kit.mjs scaffold-target <platform>.<format> --dry-run --json
node bin/publish-kit.mjs validate <path/to/publish.json> --json
node bin/publish-kit.mjs submit <path/to/publish.json> --dry-run --json
node bin/publish-kit.mjs submit <path/to/publish.json> --mode review --json
```

## 关键红线

1. 绝不点击「发布 / 提交 / 群发 / 定时确认」；公众号只推草稿箱。
2. 绝不自动登录 / 过验证码 / 2FA。
3. 绝不猜业务字段（合集 / 专栏 / 分区 / 频道 / 领域留空即跳过）。
4. 绝不重试 `sent_unconfirmed`、绝不传 `--allow-repeat` / `--force`。
5. 小红书（`xiaohongshu.note` / `card_pack` / `video`）永久零自动化且零 HTTP。
6. 单轮 `--json` 后立即按 `next_action` 汇报停手。

## 停手信号与回执口径

- `VALIDATE_FAILED` / `PLAN_BLOCKED`（exit 11）：校验/体检失败，零开浏览器。
- `LOGIN_REQUIRED`（exit 10）：请用户在浏览器窗口手动扫码。
- `HANDOFF_TO_HUMAN`（`HANDOFF_READY`）：表单已就绪交割给人，停在发布前（不是失败）；交割附带的 `review` 提示为信息性提醒。
- `NO_SLOTS`：0 个可运行槽位执行，查看 `dropped_slots` / `drop_reason` / `blocked_slots`。
- `report.missing`：同时混合「可选未填」与「合规未填」，结合 `field_sources` 与 `risks` 区分。

完整说明见 `references/commands.md` 与 `references/troubleshooting.md`。
