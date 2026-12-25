# publish-kit v2.0.0 命令速查

## 统一 CLI：`bin/publish-kit.mjs`

| 命令 | 说明 |
|---|---|
| `validate <publish.json\|dir> [--targets a,b] [--json]` | 校验单文件 `publish.json` v2（默认 `--stateless`） |
| `submit <publish.json\|dir> [--targets a,b] [--mode review\|draft\|auto] [--dry-run] [--check-only] [--no-stateless] [--json]` | 执行填单（默认 `--stateless`，零 `config.yaml`、零台账、禁用隐式 AI/位置默认） |
| `schema list [--json]` | 列出 20 个 SSOT 目标（17 自动 + 3 人工） |
| `schema show <target_id> [--json]` | 输出单个目标完整 schema 与 `page_controls` |
| `matrix [--check] [--json]` | 生成或校验 `docs/capability-matrix.md` 漂移与脱敏 |
| `doctor [--json]` | 检查 Node 版本、schema、用户目录与配置状态 |
| `install-skill [--target agents\|claude\|codex\|all] [--dir <path>] [--dry-run] [--json]` | 安装 Agent Skill 到本地目录 |
| `--version` / `-v` `[--json]` | 输出版本信息 |
| `--help` / `-h` | 显示帮助 |

## npm scripts

- `npm test`：运行 `tests/run-all.mjs` 全量跨平台离线测试
- `npm run check:matrix`：运行 `core/gen-capability-matrix.mjs --check`
- `npm run check:secrets`：运行 `core/lib/secret-scanner.mjs --dir .`
- `npm run install-skill`：运行 `bin/install-skill.mjs`

## 环境变量

- `PUBLISH_KIT_HOME`：覆写外部用户目录（默认 Windows `%LOCALAPPDATA%\publish-kit`，POSIX `~/.config/publish-kit`）
- `PUBLISH_KIT_CONFIG`：显式指定外部 `config.yaml` 路径
- `WECHAT_APP_ID` / `WECHAT_APP_SECRET`：公众号 API 凭证环境变量覆写
