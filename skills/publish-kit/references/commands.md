# publish-kit v2.7.1 命令速查

## 统一 CLI：`bin/publish-kit.mjs`

| 命令 | 说明 |
|---|---|
| `init --targets <csv> [--out <file>] [--json]` | 只生成 JSON 模板。按 `required_files` 提供真实素材后再校验 |
| `spec <target\|csv> [--json]` | 输出精简上游备料视图（`cover_spec`、`limits`、`fields_by_tier`、`pending_live_verify`） |
| `prep --targets <csv> [--mode min\|recommended\|full] [--override <path>] [--emit-bundle <path>] [--format json\|md] [--json]` | 计算跨平台标题/正文交集、Greedy Set Cover 最小封面集合与可选 `publish.json` v2 骨架 |
| `count --target <id> (--file <path> \| --text <str>) [--field title\|body\|digest] [--json]` | 按 SSOT 真实计量单位（`code_points` / `utf16_units` / `utf8_bytes` / `x_weighted`）统计字数并检出禁用字符 |
| `validate <publish.json\|dir> [--targets a,b] [--mode review\|draft\|auto] [--browser ego-lite\|chrome] [--chrome-profile <abs>] [--no-stateless] [--json]` | 校验单文件 `publish.json` v2（默认 `--stateless`） |
| `submit <publish.json\|dir> [--targets a,b] [--mode review\|draft\|auto] [--browser ego-lite\|chrome] [--chrome-profile <abs>] [--dry-run] [--check-only] [--no-stateless] [--json]` | 执行填单或官方 API 分发（默认 `--stateless`，零 `config.yaml`、停在发布按钮前） |
| `schema list [--json]` | 列出 22 个 SSOT 目标（19 自动 + 3 人工） |
| `schema show <target_id> [--json]` | 输出单个目标完整 schema 与 `page_controls` |
| `matrix [--check] [--json]` | 生成或校验 `docs/capability-matrix.md` 漂移与脱敏 |
| `scaffold-target <platform>.<format> [--dry-run] [--json]` | 生成目标脚手架（schema + driver + test） |
| `doctor [publish.json\|dir] [--targets a,b] [--mode review\|draft\|auto] [--browser ego-lite\|chrome] [--chrome-profile <abs>] [--probe-api [youtube\|x]] [--json]` | 检查 Node 版本、schema、用户目录与 `envFilePath`/`envFilePresent`；带文件或 `--targets` 时按路由检查本地前置条件（含缺失可选依赖 `CHROME_DEPENDENCY_MISSING`）；普通 `doctor` 100% 离线，加 `--probe-api` 执行只读凭据探测（YouTube 1 quota unit / X `GET /2/users/me`） |
| `install-skill [--agent agents\|claude\|codex\|cursor\|all] [--dir <path>] [--dry-run] [--json]` | 安装 Agent Skill 到本地目录（兼容 `--target` 别名） |
| `--version` / `-v` `[--json]` | 输出版本信息 |
| `--help` / `-h` | 显示帮助 |

## 冷启动与阻断

在发行库根目录运行以下命令。使用尚未存在的输出路径。纯文字示例无需素材或凭据。

```bash
node bin/publish-kit.mjs init --targets toutiao.post,x.post --out browser-demo.json --json
node bin/publish-kit.mjs validate browser-demo.json --json
node bin/publish-kit.mjs submit browser-demo.json --dry-run --json
```

对于 `init --targets youtube.video,weibo.post --out media-demo.json --json`，请自行在 JSON 旁准备 `media/clip.mp4`（视频）和 `media/img-01.png`（首张图），也可按实际文件改写 `assets.video` 和 `assets.images[0]`。确认路径后运行 `validate media-demo.json` 和 `submit media-demo.json --dry-run`。生成器不创建素材，不验证文件内容。

`doctor [publish.json] [--targets csv]` 按目标检查本地前置条件。默认 EgoLite。可选 Chrome 仅支持人工交接。给 `doctor`、`validate`、`submit --dry-run` 和经授权的实际 `submit` 传入相同的 `--browser chrome --chrome-profile <专属绝对路径> --mode review`。

PowerShell 中先执行 `$dir = Join-Path $env:LOCALAPPDATA 'publish-kit\chrome-test-profile'`，再用 `--chrome-profile "$dir"`。即便由环境变量选择 Chrome，也必须显式指定 `--mode review`。显式传 `--mode draft` 会阻断网页目标并提示改用 `--targets` + `--mode review`，API 草稿目标保持 `--mode draft`。相对路径属于参数错误（2）。绝对路径通过参数检查后，目录名或位置不合规属于目标预检错误（带文件的 doctor、validate 和预演返回 11，仅检查浏览器的 doctor 返回 10）。失败禁止隐式降级至 EgoLite 或 API。

三阶段边界：离线预演（`doctor` / `validate` / `submit --dry-run`）仅校验契约与本地前置条件，不打开网页或验证回读；16 个浏览器目标通过离线预演不代表实站支持或通过；真实回读需查看实际填单后的字段状态，最终人工确认由本人补齐缺项并决定是否发布。

衍生文档（`docs/capability-matrix.md` 与 `README.md` 的 `CAPABILITY-OVERVIEW` 块）勿手工编辑：修改维护源（`schemas/targets/*.json` 或 `core/gen-capability-matrix.mjs`；上游维护源在 `06_tools/gen-capability-matrix.mjs`）后，运行 `node core/gen-capability-matrix.mjs`、`node core/gen-capability-matrix.mjs --update-readme README.md` 与 `npm run check:matrix && npm run check:readme` 再生成并校验。

校验和预演只要有目标阻断就返回 11。预演中 `PARTIAL_PLAN_BLOCKED` 表示部分阻断，`PLAN_BLOCKED` 表示全部阻断。实际执行时全阻断返回 11，部分驱动成功并有目标被阻断则返回 20（`PARTIAL_BLOCKED_AND_COMPLETED`）。仅人工备料并有阻断时为 11。查看 `targets`、`blocked_slots` 和 `receipt_paths`，勿重跑已触达的目标。

## 上游备料前置命令（`spec` / `prep` / `count`）

全部 100% 离线只读（仅 `--emit-bundle` 写入指定骨架文件），严格从 `schemas/targets/*.json` 派生。全 22 目标比例与踩坑速查见 `references/upstream-prep.md`。

### `spec <target|csv> [--json]`

- 支持单目标（`zhihu.video`）或逗号分隔多目标（`zhihu.video,bilibili.video`）。
- 退出码：`0`（`SPEC_OK`）；`2`（`INVALID_ARGS` 或 `UNKNOWN_TARGET`）。
- 单目标返回结构：`{ ok, code: "SPEC_OK", exitCode: 0, target, platform, format, line, label, automation, default_transport, transports, limits, cover_spec, media_behaviors, tags_format, fields_by_tier, pending_live_verify }`。
- 多目标返回结构：`{ ok, code: "SPEC_OK", exitCode: 0, count, targets: { [id]: spec }, specs: [...] }`。

```bash
node bin/publish-kit.mjs spec zhihu.video --json
node bin/publish-kit.mjs spec bilibili.video,zhihu.video --json
```

### `prep --targets <csv> [--mode min|recommended|full] [--override <path>] [--emit-bundle <path>] [--format json|md] [--json]`

- `--mode`：
  - `min`：仅包含 `schema` / `runtime` / `page_form` 硬必填封面槽位。
  - `recommended`（默认）：涵盖常用推荐封面并求最小比例并集（`Greedy Set Cover`）。
  - `full`：每个槽位单独列出一张专用封面。
- `--override <path>`：可选 JSON/YAML 业务收窄覆盖文件。**只允许收窄**（如降低 `images_max` / `title_max`），任何放宽平台硬上下限（`title_max` 变大、`title_min` 变小等）均抛出 `OVERRIDE_RELAX_FORBIDDEN`（exit `2`）。
- `--emit-bundle <path>`：按求解结果生成已挂载共享封面路径（如 `covers/cover-16x9.png`）的 `publish.json` v2 骨架。
- `--format <json|md>`：默认文本输出 Markdown，加 `--json` 或 `--format json` 输出 JSON；同时传 `--format md --json` 时 JSON 中附带 `markdown` 字段。
- 返回结构：`{ ok, code: "PREP_OK", exitCode: 0, mode, targets, skipped_targets, title_rule, body_rule, covers: { mode, count, files, slot_assignments }, media_intersection, fields_by_tier, tags_formats, pending_live_verify, emit_bundle? }`。

```bash
node bin/publish-kit.mjs prep --targets bilibili.video,douyin.video,shipinhao.video,zhihu.video,weibo.video --mode min --format md
node bin/publish-kit.mjs prep --targets zhihu.video,bilibili.video --mode recommended --emit-bundle ./publish.json --json
```

### `count --target <id> (--file <path> | --text <str>) [--field title|body|digest] [--json]`

- `--file <path>` 与 `--text <str>` 二选一互斥；`--field` 默认 `body`（支持 `title`、`short_title`、`body`、`body_file`、`digest`、`lead`）。
- 按目标真实单位计量：`x.post` 为 `x_weighted`（CJK/宽字符×2）；`douyin.article` 标题为 `utf16_units`；`wechat.newspic` 附带 `utf8_bytes` 参考上限 `2678`（超参考线仍 `ok: true` 但置 `advisory_bytes_exceeded: true`）；`shipinhao.video` 短标题检出 `[-#，,]` 禁用字符。
- 退出码：`0`（`COUNT_OK`，`ok: true`）；`11`（`COUNT_EXCEEDED`，`ok: false`：超出硬上限、低于下限或命中 `pattern_forbidden`）；`2`（`INVALID_ARGS` 或 `UNKNOWN_TARGET`）。
- 返回结构：`{ ok, code: "COUNT_OK"|"COUNT_EXCEEDED", exitCode, target, field, unit, unit_label, current, min, max, remaining, current_bytes, advisory_max_bytes, advisory_bytes_exceeded, forbidden_chars_found, overflow_behavior }`。

```bash
node bin/publish-kit.mjs count --target x.post --text "中文测试" --json
node bin/publish-kit.mjs count --target shipinhao.video --field short_title --text "测试#标题" --json
node bin/publish-kit.mjs count --target wechat.newspic --file ./body.txt --json
```

## 定时发布（`fields.schedule_at`）· v2.7.0

- **值格式**：具体时刻字符串（`"2027-01-01T20:00:00+08:00"`；兼容 `"YYYY-MM-DD HH:MM"` / `"YYYY-MM-DDTHH:MM"`，按 Asia/Shanghai 解释）→ 真填写；`true` / `"readonly_verify"` / `"verified_readonly"` → 只读校验；`false` / 缺省 → 跳过。
- **离线门禁**：`validate` / `doctor` / `submit --dry-run` 按 SSOT 的 `schedule_window`（`min_ahead_minutes` / `max_ahead_minutes`）判 `SCHEDULE_FORMAT_INVALID` / `SCHEDULE_TOO_SOON` / `SCHEDULE_TOO_FAR`；目标无定时能力（`schedule_support.status`）→ `SCHEDULE_UNSUPPORTED`。
- **回执**：真填写成功 = `applied` + `schedule_set: true`；只读校验 = `verified_readonly` + `schedule_set: false`（**不算 applied**）；失败 = `failed` + `scheduleFailed: true`（不降级为立即发布）。
- **终点**：页面停在带定时时刻的表单上，最终提交由本人点。

```bash
# 离线先验窗口（不碰浏览器）
node bin/publish-kit.mjs validate publish.json --mode review --json
# 真填写（review：填入 + 回读，停在确认前）
node bin/publish-kit.mjs submit publish.json --mode review --json
```

```json
{ "schema_version": "2.0", "targets": { "zhihu.pin": { "enabled": true, "fields": { "body": "正文……", "schedule_at": "2027-01-01T20:00:00+08:00" } } } }
```

## npm scripts

- `npm test`：运行 `tests/run-all.mjs` 全量跨平台离线测试
- `npm run check:matrix`：运行 `core/gen-capability-matrix.mjs --check`
- `npm run check:readme`：运行 `core/gen-capability-matrix.mjs --check-readme README.md`
- `npm run gen:prep`：运行 `core/gen-capability-matrix.mjs --update-prep skills/publish-kit/references/upstream-prep.md`
- `npm run check:prep`：运行 `core/gen-capability-matrix.mjs --check-prep skills/publish-kit/references/upstream-prep.md`
- `npm run check:secrets`：运行 `core/lib/secret-scanner.mjs --dir .`
- `npm run install-skill`：运行 `bin/install-skill.mjs`

## 环境变量

- `PUBLISH_KIT_HOME`：覆写外部用户目录（默认 Windows `%LOCALAPPDATA%\publish-kit`，POSIX `~/.config/publish-kit`）；自动加载该目录下 `.env`（**严格拒收** repo-cwd 或含 `.git` 目录下的 `.env`）
- `PUBLISH_KIT_CONFIG`：显式指定外部 `config.yaml` 路径（未显式指定且仓内无 `config.yaml` 时回退用户目录 `config.yaml`；显式指定或 `--stateless` 下禁用用户目录凭据兜底）
- `OP_SCREENSHOT_DIR`：覆写截图输出目录（默认在 `PUBLISH_KIT_HOME` 或 `--stateless` 下落入 `defaultUserDataDir()/screenshots`，不污染仓库）
- `X_TRANSPORT`：设 `api` 强制切换 `x.post` 为可选付费 X API v2（默认零 API 成本 EgoLite 浏览器填单；`x.post` 的 `fields.schedule_at` ISO-8601 在 review 模式**真填写**安排表（只把时刻写回 composer，**绝不点**最终 `Schedule`/`Post`））
- `WECHAT_APP_ID` / `WECHAT_APP_SECRET`：公众号 API 凭证环境变量覆写
- `YOUTUBE_ACCESS_TOKEN` / `YOUTUBE_CLIENT_ID` / `YOUTUBE_CLIENT_SECRET` / `YOUTUBE_REFRESH_TOKEN`：YouTube Data API v3 凭证环境变量覆写
- `X_ACCESS_TOKEN` / `X_CLIENT_ID` / `X_REFRESH_TOKEN` / `X_API_KEY` / `X_API_SECRET` / `X_OAUTH_TOKEN` / `X_OAUTH_TOKEN_SECRET`：X API v2 凭证环境变量覆写（忽略 app-only `X_BEARER_TOKEN`）
- `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY=http://127.0.0.1:<port>`：在需要代理访问 Google / YouTube API 的网络环境下启用 Node fetch 代理
