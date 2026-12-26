# publish-kit v2.2.0 命令速查

## 统一 CLI：`bin/publish-kit.mjs`

| 命令 | 说明 |
|---|---|
| `init --targets <csv> [--out <file>] [--json]` | 生成可通过 `validate` 的最小单文件 `publish.json` v2 |
| `validate <publish.json\|dir> [--targets a,b] [--json]` | 校验单文件 `publish.json` v2（默认 `--stateless`） |
| `submit <publish.json\|dir> [--targets a,b] [--mode review\|draft\|auto] [--dry-run] [--check-only] [--no-stateless] [--json]` | 执行填单或官方 API 分发（默认 `--stateless`，零 `config.yaml`、停在发布按钮前） |
| `schema list [--json]` | 列出 22 个 SSOT 目标（19 自动 + 3 人工） |
| `schema show <target_id> [--json]` | 输出单个目标完整 schema 与 `page_controls` |
| `matrix [--check] [--json]` | 生成或校验 `docs/capability-matrix.md` 漂移与脱敏 |
| `scaffold-target <platform>.<format> [--dry-run] [--json]` | 生成目标脚手架（schema + driver + test） |
| `doctor [--json]` | 检查 Node 版本、schema、用户目录与配置状态 |
| `install-skill [--agent agents\|claude\|codex\|cursor\|all] [--dir <path>] [--dry-run] [--json]` | 安装 Agent Skill 到本地目录（兼容 `--target` 别名） |
| `--version` / `-v` `[--json]` | 输出版本信息 |
| `--help` / `-h` | 显示帮助 |

## npm scripts

- `npm test`：运行 `tests/run-all.mjs` 全量跨平台离线测试
- `npm run check:matrix`：运行 `core/gen-capability-matrix.mjs --check`
- `npm run check:readme`：运行 `core/gen-capability-matrix.mjs --check-readme README.md`
- `npm run check:secrets`：运行 `core/lib/secret-scanner.mjs --dir .`
- `npm run install-skill`：运行 `bin/install-skill.mjs`

## 环境变量

- `PUBLISH_KIT_HOME`：覆写外部用户目录（默认 Windows `%LOCALAPPDATA%\publish-kit`，POSIX `~/.config/publish-kit`）
- `PUBLISH_KIT_CONFIG`：显式指定外部 `config.yaml` 路径
- `WECHAT_APP_ID` / `WECHAT_APP_SECRET`：公众号 API 凭证环境变量覆写
- `YOUTUBE_ACCESS_TOKEN`：YouTube Data API v3 凭证环境变量覆写
- `X_ACCESS_TOKEN`：X API v2 凭证环境变量覆写
