# publish-kit v2.7.1 排障速查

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
| `INVALID_ARGS` (exit 2) | CLI 参数错误、相对 `--chrome-profile` 路径或 schema 参数不合法 | 按提示修正参数后重跑；Chrome `--chrome-profile` 须传专属绝对路径 |
| `CHROME_DEPENDENCY_MISSING` (exit 11/10) | 可选依赖 `playwright-core` 未安装 | 在工具根目录执行 `npm ci --include=optional --ignore-scripts`（勿下载 Chromium）；仅用 EgoLite 时可忽略 |
| `CHROME_NODE_VERSION` (exit 11/10) | Chrome 通道需要 Node.js 20 或更高版本 | 升级至 Node.js 20+ 后重跑，或改用默认 EgoLite |
| `CHROME_NOT_FOUND` (exit 11/10) | 标准安装位置未找到正式版 Google Chrome | 在标准位置安装正式版 Google Chrome（无需下载 Chromium） |
| `CHROME_REVIEW_ONLY` / `UNSUPPORTED_MODE` (exit 11/10) | Chrome 网页目标未显式传 `--mode review` 或请求了 `--mode draft` | 用 `--targets` 单选网页目标改用 `--mode review` 人工交接；API 草稿目标单独保留 `--mode draft`。禁止隐式降级到 EgoLite/API |
| `CHROME_PROFILE_REQUIRED` / `CHROME_PROFILE_INVALID` (exit 11/10) | 缺失专用绝对目录，或目录名/位置不合规、指向日常目录或链接 | 使用用户本地 `publish-kit/chrome-名称-profile` 绝对路径（带文件预检 exit 11，独立 `doctor` exit 10） |
| `CHROME_PROFILE_BUSY` (exit 11/10) | 专属测试目录被占用或遗留锁标记 | 先保存待核内容并正常关闭该专属窗口后重试；禁止强关、删锁或自动重试 |
| `CHROME_PROFILE_BUSY_OR_LAUNCH_FAILED` | 启动期专属目录被占用、Chrome 安装异常或目录权限不足 | 保存待核内容并手动关闭使用该专属目录的全部 Chrome 窗口，再由工具重开；仍失败请检查 Chrome 安装与目录权限，禁止强关、删锁或复制登录数据 |
| `CHROME_REVIEW_BLOCKED` | 填单期间拦截到危险发布请求或小红书请求，交接/释放阶段被锁死以防假成功 | 立即停止，核对页面与回执中的阻断细节；严禁绕过守卫、自动重试或切换通道重跑 |
| `CHROME_PUBLISH_BLOCKED` / `CHROME_GUARD_INIT_FAILED` / `CHROME_GUARD_UNAVAILABLE` / `CHROME_GUARD_DOCUMENT_CHANGED` | 操作可能导致提交、守卫不可用或文档已切换 | 立即停止，核对页面和逐目标回执。禁止绕过守卫、自动重试或更换通道重跑 |
| `douyin.video` 交接时显示 `failed: cover` | 横竖封面编辑模式可能未切换成功 | 请本人在交接页补齐并核对封面，勿重新上传视频 |
| `weibo.video` / `douyin.article` / `weibo.article` 交接后人工确认 | 站点控件差异或需本人决策的合规/推荐项 | `weibo.video` 由本人填写原创/二创与自主声明；`douyin.article`、`weibo.article` 按页面要求人工确认封面、专栏与推荐设置 |
| `HANDOFF_TO_HUMAN` 附带警告文案 | 浏览器交割时的信息性提醒 | 非失败，停在发布按钮前交人工确认即可 |
| `NO_SLOTS` | 无可执行槽位 | 检查 `dropped_slots` / `drop_reason` / `blocked_slots` |
| `找不到 config.yaml` | 非 `--stateless` 模式下缺少外部配置 | 使用默认 `--stateless`，或将 `config.yaml` 放入 `defaultUserDataDir()` |
| `npm run check:secrets` 报错 | 源码/文档包含敏感字面量、公网 IP 或内部路径 | 移除或改为占位符，严禁跳过或放宽门禁 |

> 实际执行发生登录或凭据问题时可能返回 10；仅人工备料并有阻断时返回 11。逐项检查结果，不能仅凭退出码判断是否已有平台操作。离线预演（`doctor` / `validate` / `submit --dry-run`）不代表真实页面回读通过，最终发布须由本人人工确认。

## 调试原则

1. 先跑 `node bin/publish-kit.mjs doctor --json` 与 `validate --json`。
2. 遇到选择器失效，先读对应 `platforms/<target>.mjs` 顶部注释和真实 DOM 探针输出，再用 `clickVerified` 修复并补充离线测试。
3. 严禁修改红线行为（绝不自动点发布、绝不绕过登录、绝不触碰小红书自动化）。
