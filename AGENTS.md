# AGENTS.md

给 AI agent 的操作说明。**人类用户请读 [README.md](README.md)。**
聚焦版 skill 在 [`skills/publish-kit/SKILL.md`](skills/publish-kit/SKILL.md)（装法见 [`skills/publish-kit/INSTALL.md`](skills/publish-kit/INSTALL.md)）。

---

## 7 条不可打破红线

1. **绝不点击「发布 / 发送 / 发表 / 提交投稿」**：所有脚本停在发布按钮前（`ego` 末步 `--handoff 1`），公众号只推草稿箱。
2. **绝不自动登录、不过验证码、不碰 2FA**：登录失效立即报 `ASK_USER_LOGIN`，由用户人工扫码。
3. **绝不替用户猜业务字段**（分区 / 分类 / 合集 / 领域 / 配乐）：`config.yaml` 留空 = 跳过 + 告警；不要擅自修改 `config.yaml`。
4. **绝不重复发布 / 绝不重试 `sent_unconfirmed`**：`lib/ledger.cjs` 5 态 `ALREADY_TOUCHED` 拦重填；`sent_unconfirmed` 即便传 `--allow-repeat` 也硬阻断。
5. **长文平台不分期不切片**：6 条长文线整篇直出，禁止 `(1/2)` 分期后缀或截断。
6. **小红书零自动化且零 HTTP**：只允许 `via: manual` 备料；`lib/platform-urls.cjs` 对 `xiaohongshu.com` / `xhslink.com` / `xhs.cn` 零请求。
7. **单轮 `--json` 即停**：禁止轮询、禁止盲目重跑、禁止翻看 `screenshots/`，解析 `exitCode` 与 `nextAction` 后立即汇报停止。

---

## `--json` 控制面与标准流程

### 1) 环境与通道准备

```bash
node bin/init.cjs [--dry-run] [--json]       # 首次初始化（不要手工造 config.yaml）
node bin/doctor.cjs --no-launch --json        # 快速体检（配置/Node/Chrome or ego-browser）
node bin/channel-probe.cjs --json             # 双通道实时探针（nav / eval / shot）
node bin/login.cjs <平台...> [--json]         # 打开登录页（ego 模式在 ego lite 窗口内登录）
```

### 2) 清单与并行填单（单轮直达）

```bash
# 可选：先做 Markdown 转换
node bin/convert.cjs wechat --in article.md --out article-wx.html --title "标题" --json
node bin/convert.cjs zhihu  --in article.md --out article-zh.html --title "标题" --json

# 清单模式（推荐，支持图文 / 视频 / 长文 / --resume / 部分隔离）
node bin/publish-manifest.cjs <manifest.yaml> --check-only --json
node bin/publish-manifest.cjs <manifest.yaml> --dry-run --json
node bin/publish-manifest.cjs <manifest.yaml> --json

# 同物料扁平并行
node bin/publish-all.cjs --platforms douyin,weibo,zhihu --kind image \
  --media ./cards --count 8 --title "标题" --body-file body.txt --json
```

### 3) 语义化退出码与 `nextAction`

| `exitCode` | `nextAction` | 你的动作 |
|---|---|---|
| `0` | `REPORT_AND_STOP` | 成功（或部分隔离后成功），向用户汇报 `results` / `failedSlots` / `manual` 后停止 |
| `2` | `FIX_ARGUMENTS` | 参数有误，按错误信息修正 CLI 参数 |
| `10` | `FIX_CONTENT_OR_MANIFEST` | 缺 `config.yaml` 或 `--strict` / 全槽位校验失败，报出缺失物料 |
| `11` | `ASK_USER_LOGIN` | 登录态失效或公众号凭证/白名单问题，请用户人工处理 |
| `12` | `SKIP_OR_CONFIRM_REPEAT` | 台账防重或配额超限拦截（`sent_unconfirmed` 严禁重试） |
| `20` | `REPAIR_CHANNEL` | CDP / ego 通道不可用，先跑 `doctor` 与 `channel-probe` |
| `30` | `INSPECT_LOGS_AND_RETRY` | 运行期或部分槽位失败，汇报 `failedStep` 与 `logs/` 路径 |

---

## 核心架构约定

### 非阻塞部分发布（Unbound-Gate，默认 `--strict` 关闭）

- **槽位隔离**：单个槽位物料缺失、台账已触达（`resumeSkipped`）或配额超限（`quotaSkipped`）时仅跳过该槽位，其余就绪槽位正常执行（输出 `partial: true`）。传 `--strict` 恢复全量阻塞。
- **可选资源降级**：可选封面（`cover`/`vertical`/`horizontal`/`cover16x9`）或长文 `mediaDir` 缺失时告警并清空该字段，不阻塞整个槽位。
- **`bodyFallback`**：分稿不存在时回退使用 `bodyFallback` 并告警。
- **外链口径**：长文默认 `allowUrls: true`；短图文/视频发现外链或联系方式默认仅 WARN（需硬拦截时由编程调用 `lib/preflight.cjs` 传 `forbidUrls: true` / `forbidContacts: true` / `strict: true`；CLI `--strict` 控制编排层清单/台账/配额全量阻断）。

### 3 泳道调度与双驱动

- **3 泳道（`lib/publish-all.cjs`）**：`apiLanes`（公众号，不占浏览器并发额度）与 `browserLanes`（默认并发 **6**，`KIT_BROWSER_CONCURRENCY` 可覆盖，同平台多槽位串行）并行；`exclusiveLanes`（`exclusive: true`）单独串行。长任务按实测耗时从大到小优先调度。
- **双驱动（`lib/driver.cjs` + `lib/drivers/ego.cjs` + `lib/ego-direct.cjs`）**：
  - `playwright`（默认）：惰性加载 `patchright` 连 CDP Chrome。
  - `ego`：`lib/ego-direct.cjs` 直接启动 `ego-browser.exe`，通过临时 `.mjs` wrapper 注入 `globalThis.__KIT_ARGS__`（零 PowerShell 冷启动）；Windows 存在浏览器槽位时先调 `bin/ego-window-restore.ps1`。
  - 编排器仅在序列最后一条命令注入 `--handoff 1`；空间归用户时自动换 `-r2/-r3` 新空间名，绝不调 `claimTaskSpace` 或 `task.finish()`。
  - 每次尝试写独立结果文件（`lib/result-file.cjs`：`--result-file` + `KIT_RESULT:`）与独立轮次日志（`--attempt N`）。

### 15 条自动通道（唯一事实源：`lib/platforms.cjs`）

| 形态 | 平台与脚本 |
|---|---|
| **视频 (5)** | `douyin.cjs --kind video` · `bilibili.cjs`（`--tags` 必填） · `zhihu.cjs` · `weibo.cjs` · `shipinhao.cjs`（短标题 ≤16 硬闸） |
| **图文 (4)** | `douyin.cjs --kind image`（多命令模型） · `weibo-image.cjs` · `zhihu-pin.cjs` · `wechat.cjs`（newspic API，≤1265 字且 ≤2200 UTF-8 字节） |
| **长文 (6)** | `wechat-article.cjs`（API ≤20000 字）/ `wechat-article-browser.cjs`（超限自动降级网页） · `zhihu-article.cjs` · `weibo-article.cjs` · `toutiao-article.cjs` · `bilibili-opus.cjs`（TipTap 两段式+PicGo，无需 tags） · `douyin-article.cjs` |
| **人工 (1)** | `xiaohongshu`（`via: manual`） |

### 横向能力层（`lib/`）

| 模块 | 职责 |
|---|---|
| `lib/exit-codes.cjs` | `EXIT` 码表、`nextActionFor()`、`exitCodeForResults()` |
| `lib/ego-direct.cjs` | 直调 `ego-browser.exe`、wrapper 注入与清理、看门狗 `killTree` |
| `lib/result-file.cjs` | 原子写读 `--result-file` JSON 与 `KIT_RESULT:` |
| `lib/channel-probe.cjs` | 双通道 `nav` / `eval` / `shot` 实时探针 |
| `lib/wait.cjs` / `lib/shot.cjs` / `lib/log.cjs` | `waitFor`（页面关闭快退）、`fillLongText`（`chunk` 分块回退）、6s 降级截图、增量耗时日志 |
| `lib/preflight.cjs` / `lib/guard.cjs` | 起浏览器前图集/字节/连续性/文件头体检、`fillGuard`、`materialGuard`、`closeStalePages` |
| `lib/ledger.cjs` / `lib/quota-guard.cjs` | 5 态 `ALREADY_TOUCHED` 防重与断点续跑、Asia/Shanghai 日配额守卫 |
| `lib/longform*.cjs` / `md-to-*.cjs` / `paste-html.cjs` / `picgo-upload.cjs` | Markdown 转换、公众号/知乎通道路由、剪贴板/execCommand 粘贴、PicGo 缓存上传 |
| `lib/bigfile-upload.cjs` / `lib/zhihu-upload-gate.cjs` | >48MB CDP 直传、知乎传图双判据门禁 |
| `lib/platform-urls.cjs` | 跨平台链接域名闸 + 小红书零 HTTP 核验 |

---

## 改代码与自检纪律

- 改选择题/选择器前先读目标脚本头部与正文的坑位注释，出现「看着对但结果恒空」时先写真机探针抓地面真相，不猜参数。
- `lib/` 改动后必须跑 `node selftest.cjs`（当前 **228 项**离线自检，不写入 `./logs/`）；平台脚本改动后至少跑 `node --check platforms/<file>.cjs`。
- 大文件（>48MB）走 `lib/bigfile-upload.cjs` 的 `setVideoFile()`；不要动 `runtime.profile_dir`。
