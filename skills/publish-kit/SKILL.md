---
name: publish-kit
description: |
  Single-file publish.json v2 multi-platform form-filler & API publisher (publish-kit v2.7.0, pure ESM).
  22 active targets (19 auto + 3 manual), 190/236 (80.5%) coverage, ?=0 / 298 controls.
  Zero-browser official APIs (WeChat / YouTube / optional X v2) + browser fill (default EgoLite, optional Chrome review) stopping before Publish.
  Flash-first 1-2 turn JSON workflow: init -> validate -> submit --mode review -> report & stop.
---

# publish-kit v2.7.0 (Flash-First Agent Skill)

> **One `publish.json` v2: set fields are applied; unset fields are skipped untouched.**  
> **单份 `publish.json` v2：有的就操作，没有的就跳过。** 默认 `--stateless`（无需 `config.yaml` 与 `assets.json`，支持内联 `fields.body`），**绝不点击发布**。

## Step 0 上游备料前置（`prep` / `spec` / `count`）

先求解最小封面集与字数/格式红线再创作或出图，全 22 目标备料速查见 `references/upstream-prep.md`：

```bash
node bin/publish-kit.mjs prep --targets bilibili.video,douyin.video,shipinhao.video --mode recommended --format md
node bin/publish-kit.mjs prep --targets bilibili.video,douyin.video,shipinhao.video --emit-bundle publish.json --json
node bin/publish-kit.mjs spec zhihu.video --json
node bin/publish-kit.mjs count --target x.post --file copy/x.txt --json
```

## 60-Second Workflow / 标准闭环（1–2 轮即停）

```bash
# 1. Optional text-only starter in an empty directory. Never overwrite a user's file.
node bin/publish-kit.mjs init --targets toutiao.post,x.post --out browser-demo.json --json

# 2. Inspect CLI version, targets / environment (no config.yaml required)
node bin/publish-kit.mjs --version
node bin/publish-kit.mjs schema list --json
node bin/publish-kit.mjs doctor --json

# 3. Validate offline (zero browser) and inspect effective_endpoints / side_effect first
node bin/publish-kit.mjs validate browser-demo.json --json
node bin/publish-kit.mjs submit browser-demo.json --dry-run --json
node bin/publish-kit.mjs doctor browser-demo.json --json

# 4. Only execute authorized, real content. Never submit the sample.
node bin/publish-kit.mjs submit <path/to/publish.json> --mode review --json

# 5. Add a new target scaffold
node bin/publish-kit.mjs scaffold-target <platform>.<format> --dry-run --json
```

## 定时发布（`fields.schedule_at`）· v2.7.0

`fields.schedule_at` 三种值：

- **具体时刻字符串**（`"2027-01-01T20:00:00+08:00"`，兼容 `"YYYY-MM-DD HH:MM"` 按 Asia/Shanghai 解释）→ **真填写**：切到平台定时控件、写入时刻、**回读核对**，**停在最终提交前**交人点。回执：`applied('schedule_at', …)` + `schedule_set: true`。
- `true` / `"readonly_verify"` / `"verified_readonly"` → 旧版**只读校验**（只确认控件在位）。回执记 `verified_readonly`，**不是** `applied`，`schedule_set: false`。
- `false` / 缺省 → 严格 skip-unset，零触碰。

离线窗口门禁（`validate` / `doctor` / `submit --dry-run`）：`SCHEDULE_FORMAT_INVALID` / `SCHEDULE_TOO_SOON` / `SCHEDULE_TOO_FAR` / `SCHEDULE_UNSUPPORTED`，消息写明该平台窗口（见 `README.md` 的「全平台定时窗口表」）。

已真填写：B站视频 / B站专栏（**须在 `visibility=self` 之前**）/ 知乎想法·专栏·视频 / X 浏览器安排表（composer 按钮变「Schedule」但**绝不点它**）/ YouTube（`schedule_at` 是 `publish_at` 的别名）。

```json
{
  "schema_version": "2.0",
  "targets": {
    "zhihu.pin": {
      "enabled": true,
      "assets": { "images": ["media/img-01.png"] },
      "fields": { "body": "正文……", "schedule_at": "2027-01-01T20:00:00+08:00" }
    }
  }
}
```

## Official API Zero-Browser Channels / 官方 API 通道

- `youtube.video` (YouTube Data API v3, 14/14 supported controls, 5/5 fields checked in the latest private upload): video description uses **`fields.body`** (not `description`); `--mode review` **forces `privacyStatus: "private"`**; `captions.insert` uses RFC 2387 `multipart/related`; `fields.schedule_at` is an **alias of `fields.publish_at`** (either one works, the API still sends `status.publishAt`, and setting it forces `privacyStatus: "private"`); pre-network `invalid_client_secret_format` guard (exit `10`, zero echo); on restricted networks pass `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY=http://127.0.0.1:<port>`.
- `x.post`: **zero-cost EgoLite browser default** (`x-post-browser.mjs`, v2.5.0 EgoLite 6/6 comparison and Chrome 159 handoff passed, stops before `tweetButton`, CJK×2 280 check; optional `fields.schedule_at` ISO-8601 **真填写** the schedule sheet in review mode (v2.7.0: writes the chosen time back into the composer, readback verified, **never** clicks the final `Schedule`/`Post`); requires user-supplied proxy for `x.com`). Optional paid **X API v2** (`x-post.mjs`) when X credentials are configured or `X_TRANSPORT=api` / `fields.transport: "api"` is set — `--mode review` still **hard-blocks live `POST /2/tweets`** (dry-run only). Supports OAuth 2.0 `X_ACCESS_TOKEN`, OAuth 2.0 refresh (`X_CLIENT_ID`+`X_REFRESH_TOKEN`+optional `X_CLIENT_SECRET`), and RFC 5849 OAuth 1.0a HMAC-SHA1 4-key signing (app-only `X_BEARER_TOKEN` is ignored).
- Read-only auth probe (optional; plain `doctor` stays 100% offline): `node bin/publish-kit.mjs doctor --probe-api [youtube|x] --json`.
- Inspect `required_files` after init. Validate the actual file and inspect `targets`, `issues`, and `blocked_slots`. A mixed submit still runs eligible targets. Never retry touched slots.
- `wechat.newspic` and API-routed `wechat.article` write drafts only. API articles need `assets.cover`. Long or browser-only articles require browser handoff. Never broadcast.
- Use `doctor --targets youtube.video,wechat.newspic --json` for offline API prerequisites. Use `doctor <file> --browser ego-lite --json` for the default browser.
- Chrome is optional and only supports human review. Use `doctor`, `validate`, `submit --dry-run` and an authorized live `submit` with `--browser chrome --mode review --chrome-profile <absolute-path>`. Requires Node 20+, Google Chrome stable and optional `playwright-core` (`CHROME_DEPENDENCY_MISSING` -> `npm ci --include=optional --ignore-scripts`). Relative `--chrome-profile` exits `2`; invalid absolute path exits `11` in bundle preflight (`10` in standalone `doctor`). `--mode draft` blocks Chrome web targets with `UNSUPPORTED_MODE`/`CHROME_REVIEW_ONLY` and guides `--targets` + `--mode review`, leaving API draft targets untouched. Never use a daily profile, attach, grant permissions, pay, schedule, publish, retry after a guard failure, or fall back implicitly to EgoLite/API. Live submission may upload media or save a draft. Sign in manually, save all handoff tabs and close the dedicated window normally before reuse (never force-close or delete locks).
- Three stages remain distinct: offline preview (`doctor`/`validate`/`submit --dry-run`) != real readback != final manual confirmation. Offline preview across the 16 browser targets does not imply live-site support or pass. Report failed or unverified fields at handoff, including `douyin.video` cover completion, `weibo.video` original/repost & declaration, and `douyin.article` / `weibo.article` cover/column/recommendation settings for manual confirmation.
- Out-of-repo isolation (`.env` & `screenshots/`): credentials live strictly via env or `<PUBLISH_KIT_HOME>/.env` / `config.yaml` (`%LOCALAPPDATA%\publish-kit\.env` on Windows, `~/.config/publish-kit/.env` on POSIX; check exact path via `doctor --json` `envFilePath`; strictly refuses `.env` from a git repo cwd). Screenshots resolve via `__OP_ARGS__.screenshot_dir` > `OP_SCREENSHOT_DIR` > explicit `config.yaml` > `<PUBLISH_KIT_HOME>/screenshots` (bare `PUBLISH_KIT_HOME` without `config.yaml` never throws; zero repo writes).
- Hygiene: unset `X_*` / `YOUTUBE_*` / `WECHAT_*` in shared shells/CI when testing credential-less preflight (`x.post --mode review` still never posts live even if `X_*` is set).
- `x.post` accepts **text-only** posts (`assets.images` and `assets.video` are optional).
- `init` writes only the JSON starter. Before validating media targets, provide real files relative to that JSON or edit the asset paths. For `youtube.video`, provide `media/clip.mp4`. For `weibo.post`, provide `media/img-01.png`. Check each entry in `required_files`. Zhihu video requires a 16:9 landscape cover, including when using the legacy `cover_3x4` key.

## Hard Safety Rules / 不可打破红线

1. **Never click Publish / Submit / Broadcast / Schedule-confirm**; API channels stage private/draft/dry-run in `review`.
2. **Never auto-login or solve CAPTCHA / 2FA**; report `LOGIN_REQUIRED` and ask user to sign in.
3. **Never guess business fields** (collection / anthology / category / channel / domain).
4. **Never retry `sent_unconfirmed`**; never pass `--allow-repeat` or `--force`.
5. **Xiaohongshu** (`xiaohongshu.note` / `card_pack` / `video`) is **manual-only** (zero automation, zero HTTP).
6. **Flash-first single-pass rule**: run **1** `validate` and **1** `submit --json`, read `code` + `next_action`, summarize concisely in user language, and **stop immediately**. Do not screenshot-loop or re-run blindly.

## Exit Codes & Receipts / 退出码与停手信号

| Exit | `code` | Meaning |
|---:|---|---|
| `0` | `HANDOFF_READY` / `API_DRY_RUN_READY` / `VALIDATE_OK` / `DRY_RUN_OK` | Success (form handed off before Publish, X review dry-run ready, or validation/dry-run OK) |
| `2` | `INVALID_ARGS` | Invalid CLI arguments or schema error |
| `10` | `LOGIN_REQUIRED` (browser) / `CREDENTIALS_REQUIRED` (API) / `invalid_client_secret_format` | Auth missing or malformed: browser needs manual scan; API reports missing env vars or pre-network `client_secret` paste contamination in per-slot `error` (zero echo, NOT browser login!) |
| `11` | `PLAN_BLOCKED` / `PARTIAL_PLAN_BLOCKED` / `VALIDATE_FAILED` | Any blocked target during validation or dry-run. No dispatch. Also returned for a fully blocked execution. |
| `20` | `PARTIAL_BLOCKED_AND_COMPLETED` / `SLOT_FAILED` / `PARTIAL_FAILURE` | Real execution processed valid targets with other targets blocked, or encountered a driver failure. Check `targets`, `blocked_slots`, `results` and `receipt_paths`. |

> Authentication failures can return 10. Manual-only preparation alongside blocked targets returns 11 (`PARTIAL_MANUAL_WITH_BLOCKED`). Never retry the whole batch after partial completion.

- `HANDOFF_TO_HUMAN` (`HANDOFF_READY`): form filled and handed off before Publish (**success**, not failure).
- `NO_SLOTS`: 0 runnable slots; inspect `dropped_slots` / `drop_reason` / `blocked_slots`.
- `report.missing`: check `field_sources` + `risks` to distinguish optional unset vs compliance-gated fields.

See `references/commands.md` and `references/troubleshooting.md` for full CLI flags and troubleshooting.
