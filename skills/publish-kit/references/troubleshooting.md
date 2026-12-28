# publish-kit v2.3.4 排障速查

## 常见现象与处置

| 现象 | 根因 | 处置 |
|---|---|---|
| `VALIDATE_FAILED` / `PLAN_BLOCKED` / `PARTIAL_PLAN_BLOCKED` (exit 11) | 校验或预演中部分或全部目标阻断 | 按 `targets`、`issues` 和 `blocked_slots` 修正。init 仅写 JSON，须自行准备 `required_files` 中缺失的素材 |
| `PARTIAL_BLOCKED_AND_COMPLETED` (exit 20) | 执行时有目标已成功，另有目标被阻断 | 先核对每项回执，勿整批重跑 |
| `cover_ratio_unsupported_by_modal` | 知乎视频封面弹窗仅挂载横版 16:9 裁剪器，拒绝竖版 3:4 | 提供横版 16:9 封面（推荐 1280×720） |
| `zhihu.video` 上传后 Toast 拦截 | 知乎视频前端硬门槛 ≥100KB（`102400` bytes） | 使用 ≥100KB 的合规视频文件 |
| `mark_modal_still_open` / `mark_readback_timeout` | 知乎视频标记弹窗未关闭或读回未变更 | 查看 `diag`（`modalVisible`/`scopedVia`/`comboboxTexts`/`clickMethod`/`svgCheckPassed`/`confirmMethod`）定位真实 DOM |
| `API_DRY_RUN_READY` (exit 0) | X API v2 无草稿箱端点，`--mode review` 硬拦并输出请求计划 | 正常安全完成；仅显式 `--mode auto` 且有凭据才发线上 |
| `CREDENTIALS_REQUIRED` (exit 10) | 官方 API 通道缺少环境变量或仓外配置（注意：**严格拒收** repo-cwd 或含 `.git` 目录的 `.env`） | 将凭据放在仓外 `<PUBLISH_KIT_HOME>/.env`（用 `doctor --json` 查 `envFilePath` / `envFilePresent`）或环境变量；**非**浏览器登录问题 |
| `invalid_client_secret_format` (exit 10) | Google OAuth `client_secret` 存在粘贴污染（含空白符或 `Authorization code=...`） | 重新粘贴干净的 `GOCSPX-...`（约 35 字符，无空格/换行/多余文本）；该校验为 pre-network，且绝不回显原始 secret |
| Google / YouTube API 连接超时或失败 | 受限网络环境未开启 Node 环境变量代理 | 设置 `NODE_USE_ENV_PROXY=1` 与 `HTTPS_PROXY=http://127.0.0.1:<port>` 后重试 `doctor --probe-api youtube --json` |
| `LOGIN_REQUIRED` (exit 10) | 浏览器登录态失效 | 请用户在浏览器窗口手动扫码，禁止自动重试或代点登录 |
| `SLOT_FAILED` / `PARTIAL_FAILURE` (exit 20) | 单槽或部分槽位失败 | 查看各槽位 `code`、`error` 与 `receipt_paths` 对应回执 JSON |
| `INVALID_ARGS` (exit 2) | CLI 参数错误或 schema 参数不合法 | 按提示修正参数后重跑 |

> 实际执行发生登录或凭据问题时可能返回 10。仅人工备料并有阻断时返回 11。逐项检查结果，不能仅凭退出码判断是否已有平台操作。
| `HANDOFF_TO_HUMAN` 附带警告文案 | 浏览器交割时的信息性提醒 | 非失败，停在发布按钮前交人工确认即可 |
| `NO_SLOTS` | 无可执行槽位 | 检查 `dropped_slots` / `drop_reason` / `blocked_slots` |
| `找不到 config.yaml` | 非 `--stateless` 模式下缺少外部配置 | 使用默认 `--stateless`，或将 `config.yaml` 放入 `defaultUserDataDir()` |
| `npm run check:secrets` 报错 | 源码/文档包含敏感字面量、公网 IP 或内部路径 | 移除或改为占位符，严禁跳过或放宽门禁 |

## 调试原则

1. 先跑 `node bin/publish-kit.mjs doctor --json` 与 `validate --json`。
2. 遇到选择器失效，先读对应 `platforms/<target>.mjs` 顶部注释和真实 DOM 探针输出，再用 `clickVerified` 修复并补充离线测试。
3. 严禁修改红线行为（绝不自动点发布、绝不绕过登录、绝不触碰小红书自动化）。
