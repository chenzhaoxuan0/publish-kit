---
name: publish-kit
description: |
  Single-file publish.json v2 multi-platform form-filler & API publisher (publish-kit v2.2.0, pure ESM).
  22 active targets (19 auto + 3 manual), 190/236 (80.5%) coverage, ?=0 / 298 controls.
  Zero-browser official APIs (WeChat / YouTube / X) + EgoLite browser fill stopping before Publish.
  Flash-first 1-2 turn JSON workflow: init -> validate -> submit --mode review -> report & stop.
---

# publish-kit v2.2.0 (Flash-First Agent Skill)

> **One `publish.json` v2: set fields are applied; unset fields are skipped untouched.**  
> **单份 `publish.json` v2：有的就操作，没有的就跳过。** 默认 `--stateless`（无需 `config.yaml` 与 `assets.json`，支持内联 `fields.body`），**绝不点击发布**。

## 60-Second Workflow / 标准闭环（1–2 轮即停）

```bash
# 1. Start from a minimal valid v2 publish.json (optional)
node bin/publish-kit.mjs init --targets toutiao.post,youtube.video,x.post --out publish.json --json

# 2. Inspect targets / environment (no config.yaml required)
node bin/publish-kit.mjs schema list --json
node bin/publish-kit.mjs doctor --json

# 3. Validate offline (zero browser)
node bin/publish-kit.mjs validate <path/to/publish.json> --json

# 4. Preview or execute in review mode (stops before Publish!)
node bin/publish-kit.mjs submit <path/to/publish.json> --dry-run --json
node bin/publish-kit.mjs submit <path/to/publish.json> --mode review --json

# 5. Add a new target scaffold
node bin/publish-kit.mjs scaffold-target <platform>.<format> --dry-run --json
```

## Official API Zero-Browser Channels / 官方 API 通道

- `youtube.video` (YouTube Data API v3, 14/14 = 100%): `--mode review` **forces `privacyStatus: "private"`**.
- `x.post` (X API v2 + v1.1 Media, 7/7 = 100%): `--mode review` **hard-blocks live `POST /2/tweets`** (dry-run only; live requires explicit `--mode auto`).
- `wechat.newspic` / `wechat.article`: writes drafts only; never broadcasts.
- Credentials live strictly out-of-repo via env (`YOUTUBE_ACCESS_TOKEN`, `X_ACCESS_TOKEN`, `WECHAT_APP_ID` / `WECHAT_APP_SECRET`) or `PUBLISH_KIT_HOME` (`%LOCALAPPDATA%\publish-kit\config.yaml` / `~/.config/publish-kit/config.yaml`).

## Hard Safety Rules / 不可打破红线

1. **Never click Publish / Submit / Broadcast / Schedule-confirm**; API channels stage private/draft/dry-run in `review`.
2. **Never auto-login or solve CAPTCHA / 2FA**; report `LOGIN_REQUIRED` and ask user to sign in.
3. **Never guess business fields** (collection / anthology / category / channel / domain).
4. **Never retry `sent_unconfirmed`**; never pass `--allow-repeat` or `--force`.
5. **Xiaohongshu** (`xiaohongshu.note` / `card_pack` / `video`) is **manual-only** (zero automation, zero HTTP).
6. **Flash-first single-pass rule**: run **1** `validate` and **1** `submit --json`, read `code` + `next_action`, summarize concisely in user language, and **stop immediately**. Do not screenshot-loop or re-run blindly.

## Exit Codes & Receipts / 停手信号

- `VALIDATE_FAILED` / `PLAN_BLOCKED` (exit 11): failed offline validation/preflight; zero browser opened.
- `LOGIN_REQUIRED` (exit 10): browser session expired; user must sign in manually.
- `HANDOFF_TO_HUMAN` (`HANDOFF_READY`): form filled and handed off before Publish (**success**, not failure).
- `NO_SLOTS`: 0 runnable slots; inspect `dropped_slots` / `drop_reason` / `blocked_slots`.
- `report.missing`: check `field_sources` + `risks` to distinguish optional unset vs compliance-gated fields.

See `references/commands.md` and `references/troubleshooting.md` for full CLI flags and troubleshooting.
