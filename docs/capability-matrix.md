# publish-kit 能力矩阵与迭代路线

> 这份文档记录**每一项能力从哪来、现在什么状态、关键架构演进**。
> 目的：让后续迭代有据可依，而不是每次都从头摸索。

---

## 一、核心能力矩阵（15 条自动通道 + 人工小红书）

| 能力域 | 状态 | 实现模块 / 入口 | 说明 |
|---|---|---|---|
| **统一 CLI 与 `--json` 控制面** | ✅ | `bin/publish.cjs` · `lib/exit-codes.cjs` | 8 子命令路由；`0/2/10/11/12/20/30` 语义退出码与 `nextAction` 停机建议 |
| **双驱动（Playwright CDP + ego lite）** | ✅ | `lib/driver.cjs` · `lib/drivers/ego.cjs` · `lib/ego-direct.cjs` | Node 直调 `ego-browser.exe`，`globalThis.__KIT_ARGS__` 注入，无 PowerShell 冷启动；Windows 自动恢复最小化窗口 `bin/ego-window-restore.ps1` |
| **3 泳道并行编排** | ✅ | `lib/publish-all.cjs` · `bin/publish-all.cjs` · `bin/publish-manifest.cjs` | `apiLanes` + `browserLanes`（默认并发 **6**）+ `exclusiveLanes`；长任务优先 |
| **非阻塞部分发布（Unbound-Gate）** | ✅ | `lib/manifest.cjs` · `lib/publish-all.cjs` · `lib/preflight.cjs` | 默认 `--strict` 关闭：槽位级隔离（`failedSlots` / `resumeSkipped` / `quotaSkipped`）、可选封面/长文 `mediaDir` 降 WARN、`bodyFallback`、长文允许外链 |
| **5 态防重与断点续跑** | ✅ | `lib/ledger.cjs` | `ALREADY_TOUCHED` 5 态拦截；`sent_unconfirmed` 永不自动或 `--allow-repeat` 重试；`--resume` 过滤 |
| **单账号日配额守卫** | ✅ | `lib/quota-guard.cjs` | 可选按 `Asia/Shanghai` 日统计拦截，`--override-quota` 放行 |
| **双通道实时探针与原子结果** | ✅ | `lib/channel-probe.cjs` · `bin/channel-probe.cjs` · `lib/result-file.cjs` | `nav`/`eval`/`shot` 三项分级（`OK`/`DEGRADED`/`FAIL`）；`--result-file` 原子 JSON + `KIT_RESULT:` |
| **起浏览器前体检与页面护栏** | ✅ | `lib/preflight.cjs` · `lib/guard.cjs` · `lib/text.cjs` | 图集张数/断号/PNG-JPEG-WebP 文件头/UTF-8 2200 字节上限；`fillGuard` / `materialGuard` / `closeStalePages` |
| **等待、截图降级、日志、诊断** | ✅ | `lib/wait.cjs` · `lib/shot.cjs` · `lib/log.cjs` · `lib/diagnose.cjs` | 页面关闭快退 `waitFor`、`chunk` 可配 `fillLongText`、6s 降级截图、增量耗时日志与 `attempt` 分轮文件、6 级诊断 |
| **长文线 6 平台 + Markdown 转换** | ✅ | `lib/longform*.cjs` · `lib/md-to-*.cjs` · `lib/paste-html.cjs` · `bin/convert.cjs` | 公众号（API ≤2万字，超限/`45166` 自动降级网页）、知乎、微博、今日头条、B站专栏（两段式 `@@KITIMGnn@@`）、抖音文章；整篇直出不切片 |
| **PicGo 图床上传** | ✅ | `lib/picgo-upload.cjs` | 配置驱动 + SHA-1 内容寻址磁盘缓存 + 并发 1 稳态上传 |
| **平台注册表与链接域名闸** | ✅ | `lib/platforms.cjs` · `lib/platform-urls.cjs` | 15 通道唯一事实源；全形态 URL 校验 + 小红书（`xiaohongshu.com`/`xhslink.com`/`xhs.cn`）零 HTTP 核验 |
| **大文件直传与平台专项工具** | ✅ | `lib/bigfile-upload.cjs` · `lib/zhihu-upload-gate.cjs` · `lib/douyin-*.cjs` | >48MB CDP 原生直传（含 shadowRoot 穿透）、知乎上传双计数门禁、抖音合集/配乐/话题复用库 |
| **离线自检套件** | ✅ | `selftest.cjs` | **228 项**离线自检（不连浏览器、不污染 `./logs/`） |

---

## 二、15 条自动通道与形态映射

| 平台 key | `image` | `video` | `longform` | 运行通道 |
|---|---|---|---|---|
| `douyin` | `douyin.cjs --kind image` | `douyin.cjs --kind video` | `douyin-article.cjs` | 浏览器 |
| `weibo` | `weibo-image.cjs` | `weibo.cjs` | `weibo-article.cjs` | 浏览器 |
| `zhihu` | `zhihu-pin.cjs` | `zhihu.cjs` | `zhihu-article.cjs` | 浏览器 |
| `bilibili` | — | `bilibili.cjs` | `bilibili-opus.cjs` | 浏览器 |
| `shipinhao` | — | `shipinhao.cjs` | — | 浏览器 |
| `toutiao` | — | — | `toutiao-article.cjs` | 浏览器 |
| `wechat` | `wechat.cjs`（newspic API） | — | `wechat-article.cjs`（API） / `wechat-article-browser.cjs`（网页降级） | API / 浏览器降级 |
| `xiaohongshu` | `via: manual` | `via: manual` | `via: manual` | 零自动化 & 零 HTTP |

---

## 三、关键实测修复与工程演进

### 1. 双驱动与 `ego-direct` 直连
- **环境事实优先**：`globalThis.__KIT_ARGS__` 存在即判定为 `ego` 运行时；`patchright` 仅在 `playwright` 分支惰性加载。
- **消除 PowerShell 冷启动**：`lib/ego-direct.cjs` 直接定位并启动 `ego-browser.exe`，生成唯一临时 `.mjs` wrapper 注入 `__KIT_ARGS__`，在 `finally` 中删除并 GC 超时 wrapper，同时带硬超时与 `killTree`。
- **结果信道隔离**：`ego` 空间交还或断流时 stdout 可能被截断，所有主入口支持 `--result-file` 原子写 JSON 与 `KIT_RESULT:` 兜底。

### 2. 长文 6 平台与公众号自动降级
- **长文不分期硬约束**：`lib/manifest.cjs` 拦截 `slice`/`split`/`parts`/`chunks` 标记及 `(1/2)` 分期后缀。
- **公众号 20,000 字无缝承接**：`lib/longform-channel.cjs` 在计划期或运行期（捕获 `errcode 45166` / 超限文案）将超长文章自动路由至 `wechat-article-browser.cjs`，且网页端严格使用 `clipboard` 单一策略，避免 `execCommand` 造成双份正文。
- **B站专栏两段式粘贴**：Stage 1 将正文图片替换为 `@@KITIMGnn@@` 占位段落整体贴入 TipTap；Stage 2 经 `lib/picgo-upload.cjs` 取公开 `https` 直链（不可用时退回 `File` 剪贴板粘贴）逐张定点替换。

### 3. 非阻塞快速部分发布（Unbound-Gate）
- **从全阻断到槽位级隔离**：`manifest.buildPlan()` 将损坏槽位归入 `failedSlots`，`publishSlots()` 依次隔离 `resumeSkipped` 与 `quotaSkipped`，让其余健康槽位在单轮内完成填单；并发上限提升至 **6**，并分拆 `apiLanes` / `browserLanes` / `exclusiveLanes`。
- **平台真机判据加固**：
  - `douyin-article`：封面入口先监听原生 `filechooser` 再退回弹层。
  - `zhihu-pin`：`lib/zhihu-upload-gate.cjs` 要求渲染图数与计数器双达标，配合 `dismissPopovers` 清理浮层。
  - `douyin`：`readAlbumValue` 回读合集控件、音乐搜索兜底 + `elementFromPoint` 落点校验。
  - `weibo-image`：AI 声明点击前校验 `!isSend` 且距离发送按钮 `> 40px`。
  - `bilibili`：双比例封面切 tab 后校验预览画布中心 RGB 指纹变化。
  - `shipinhao`：`hasShadowDialogOpen` 递归 `shadowRoot` 检查弹窗关闭，且合规声明（合集/位置/AI 声明）优先于正文/标题/封面执行。
  - `wechat` newspic：增加 `bodyMaxBytes: 2200` UTF-8 字节上限，避免中英混排触发 `errcode 45166`。

---

## 四、调试纪律与边界

- **只沉淀通用机制，不混入上游业务目录结构或私有文案**。
- **硬闸必须有实测依据**（如视频号短标题 ≤16 字、公众号 newspic ≤2200 字节）；未实测上限用软线 WARN。
- **遇「逻辑看着对但结果恒空」时**：写真机探针 `import` 真实模块对照 DOM 快照，每轮只改一处，不在错误假设上调超时参数。
- **自检入口**：`node selftest.cjs`（**228 项**离线全绿）。
