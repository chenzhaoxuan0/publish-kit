# publish-kit 完整命令面

> 每个平台脚本的文件头有最权威的用法与坑位注释。
> 本文是**速查**：统一 CLI 入口、参数、`--json` 控制面、退出码、15 条通道与硬限制。
>
> ⚠️ **所有脚本必须在 publish-kit 目录下执行**（相对路径 + `config.yaml` 都在那）。

---

## 统一入口（`bin/publish.cjs`）

`npx publish-kit <命令>` 与 `node bin/publish.cjs <命令>` 路由到以下 8 个子命令：

| 命令 | 脚本 | 用途 |
|---|---|---|
| `doctor` | `bin/doctor.cjs` | 环境体检（Node / 依赖 / Chrome or ego-browser / 通道探针 / 登录态） |
| `login` | `bin/login.cjs` | 打开平台登录页（只开页不代点；`ego` 通道提示在 ego lite 窗口登录） |
| `init` | `bin/init.cjs` | 交互式首次配置向导，生成 `config.yaml`（支持 `--dry-run` `--json`） |
| `platforms` | 内置 | 列出 `platforms/*.cjs` 与基础用法 |
| `publish-all` | `bin/publish-all.cjs` | 同物料多平台并行填单（支持 `image` / `video` / `longform`） |
| `publish-manifest` | `bin/publish-manifest.cjs` | 清单驱动 3 泳道编排（支持图文/视频/长文/断点续跑/部分隔离） |
| `channel-probe` | `bin/channel-probe.cjs` | 双通道实时探针（`nav` / `eval` / `shot` 三项分级） |
| `convert` | `bin/convert.cjs` | Markdown → 公众号内联 HTML 或 知乎/通用长文语义 HTML |

---

## `--json` 控制面与语义退出码

`doctor`、`login`、`init`、`channel-probe`、`publish-all`、`publish-manifest`、`convert` 均支持 `--json`。
控制面命令固定返回 `exitCode` 与 `nextAction`（见 `lib/exit-codes.cjs`）：

| `exitCode` | 常量 | `nextAction` | 含义与处置 |
|---|---|---|---|
| `0` | `EXIT.OK` | `REPORT_AND_STOP` | 成功（或部分隔离后其余槽位成功），汇报结果后停止 |
| `2` | `EXIT.USAGE` | `FIX_ARGUMENTS` | 参数或子命令错误，修正 CLI 参数 |
| `10` | `EXIT.PREFLIGHT` | `FIX_CONTENT_OR_MANIFEST` | 体检不通过（缺 `config.yaml`、`--strict` 模式、或无可执行槽位） |
| `11` | `EXIT.LOGIN` | `ASK_USER_LOGIN` | 平台未登录或公众号凭证/白名单失效，请人工扫码/补白名单 |
| `12` | `EXIT.BLOCKED` | `SKIP_OR_CONFIRM_REPEAT` | 台账防重复闸门或日配额拦截（`sent_unconfirmed` 严禁重试） |
| `20` | `EXIT.CHANNEL` | `REPAIR_CHANNEL` | CDP / Chrome / ego-browser / 通道探针不可用 |
| `30` | `EXIT.RUNTIME` | `INSPECT_LOGS_AND_RETRY` | 运行期异常或部分槽位失败，查看日志并定位 |

---

## 环境、探针与转换

### 环境与登录

```bash
npm install
node bin/init.cjs [--dry-run] [--json]
node bin/doctor.cjs [--no-launch] [--json]
node bin/channel-probe.cjs [--channel playwright|ego] [--space <key>] [--url <url>] [--json]
node bin/login.cjs [抖音 B站 ...] [--all] [--json]
```

### Markdown 转换（`bin/convert.cjs`）

```bash
node bin/convert.cjs wechat --in <md> --out <html> [--title "..."] [--accent "#B71C1C"] \
  [--base <dir>] [--media-out <dir>] [--media-prefix media-longform] \
  [--max-chars 20000] [--keep-title-h1] [--allow-overflow] [--no-verify] [--json]

node bin/convert.cjs zhihu --in <md> --out <html> [--title "..."] [--limit-label "知乎专栏编辑器"] \
  [--max-chars 100000] [--keep-title-h1] [--no-verify] [--json]
```

- `--allow-overflow`：允许公众号转换后超过 20,000 字符（降为告警），交由 `wechat-article-browser.cjs` 走网页粘贴。
- 默认开启逐字完整性校验（`verifyCompleteness`），`--no-verify` 可跳过。

---

## 编排入口

### 清单驱动（推荐：`bin/publish-manifest.cjs`）

```bash
node bin/publish-manifest.cjs <清单.yaml> --dry-run [--json]
node bin/publish-manifest.cjs <清单.yaml> --check-only [--json]
node bin/publish-manifest.cjs <清单.yaml> [--variants image,video] [--only douyin,zhihu] [--resume] [--json]
```

| 参数 | 说明 |
|---|---|
| `--variants` | 只跑指定分发变体（逗号分隔） |
| `--only` | 只跑指定平台（逗号分隔） |
| `--dry-run` | 只打印展开后的命令计划，不执行 |
| `--check-only` | 只做本地体检，不起浏览器 |
| `--concurrency` | 浏览器泳道并发上限，**默认 6**（亦可读环境变量 `KIT_BROWSER_CONCURRENCY`） |
| `--content-key` | 覆盖清单 `content.key`（用于台账防重与断点续跑） |
| `--resume` | 断点续跑：跳过台账 `ALREADY_TOUCHED` 5 态（`manual-handoff`/`filled`/`published`/`scheduled`/`sent_unconfirmed`） |
| `--strict` | 开启严格模式：任一槽位校验/台账/配额异常即整轮中止（默认关闭，仅隔离失败槽位并设 `partial: true`） |
| `--override-quota` | 忽略日配额拦截继续执行（默认拦截超限槽位） |
| `--skip-probe` | 浏览器槽位失败后跳过自动 `channel-probe` |
| `--allow-repeat` | 显式允许重复（对 `sent_unconfirmed` 无效，永不重试） |
| `--no-retry` | 关闭失败单步自动重试 |
| `--json` | 输出单行机器可读 JSON 并按 `exitCode` 退出 |

### 扁平并行（`bin/publish-all.cjs`）

```bash
node bin/publish-all.cjs --platforms douyin,weibo,zhihu --kind image \
  --media ./cards --count 8 --title "标题" --body-file body.txt --json

node bin/publish-all.cjs --platforms douyin,weibo,zhihu,bilibili,shipinhao --kind video \
  --video a.mp4 --title "标题" --body-file desc.txt --cover c.png --tags "AI,大模型" --json
```

支持 `--kind image|video|longform`，除上述编排参数外还支持 `--media-dir`、`--cover`、`--tags`。

### 双驱动与 ego 直连参数

- `playwright`（默认）：由 `patchright` 连接 `runtime.cdp_url`。
- `ego`：通过 `lib/ego-direct.cjs` 直接启动 `ego-browser.exe`，以临时 `.mjs` wrapper 注入 `globalThis.__KIT_ARGS__`（无 PowerShell 冷启动）；Windows 下存在浏览器槽位时先调 `bin/ego-window-restore.ps1`。
- 平台脚本在 ego 模式下接收：
  - `--space-key <key>`：决定 TaskSpace 名称 `<prefix>-<platform>-<kind>-<key>`
  - `--space-id <id>`：显式接管指定空间
  - `--handoff 1`：**仅最后一条命令注入**，执行 `session.handOff()` 交还用户点发布

### 离线自检

```bash
node selftest.cjs              # 228 项：等待/日志/体检/台账/配额/3泳道编排/清单/长文转换/ego-direct/exit-codes
```

---

## 15 条自动通道全览

### 图文线（4 条）

| 平台 | 脚本 | 关键参数与说明 |
|---|---|---|
| 抖音图文 | `platforms/douyin.cjs --kind image` | 多命令模型：`open` → `upload` → `fill` → `music` → `collect` → `shot`；逐张上传 + 渲染缩略图计数 |
| 微博九宫格 | `platforms/weibo-image.cjs` | `--media <dir> --count N --body-file <f> [--title "..."] [--no-declare]`；标题并入首行，双 `#tag#` |
| 知乎想法 | `platforms/zhihu-pin.cjs` | `--media <dir> --body-file <f> [--count N] [--title "..."] [--title-in-body] [--manual-images]` |
| 公众号贴图 | `platforms/wechat.cjs` | 子命令 `ip` / `check` / `list` / `verify` / `push`（API 推草稿箱；`--material-ids` 可复用素材） |

### 视频线（5 条）

| 平台 | 脚本 | 关键参数与说明 |
|---|---|---|
| 抖音视频 | `platforms/douyin.cjs --kind video` | `open` → `upload --file` → `fill` → `cover --vertical --horizontal` → `collect` → `shot` |
| B站视频 | `platforms/bilibili.cjs` | `--video <mp4> --title "..." --body-file <f> --tags "a,b" [--tags-file <f>] [--cover <4x3>] [--cover-16x9 <16x9>]`；支持 `cover` 子命令 |
| 知乎视频 | `platforms/zhihu.cjs` | `--video <mp4> --title "..." --body-file <f> [--cover <png>] [--field "..."]`；支持 `cover` 子命令 |
| 微博视频 | `platforms/weibo.cjs` | `--video <mp4> --title "..." --body-file <f> [--cover <3x4>]`；支持 `cover` / `fill` / `channel` / `statement` |
| 视频号 | `platforms/shipinhao.cjs` | `--video <mp4> --title "≤16字" --body-file <f> [--cover <png>] [--album "..."] [--location off]`；支持 `open` / `cover` / `fix` |

### 长文线（6 条，整篇直出，绝不切片）

公共长文参数（浏览器通道由 `lib/longform-browser.cjs` 统一解析）：
`--title "..." --body-file <html|md> [--cover <png>] [--media-dir <dir>] [--digest "..."] [--author "..."] [--source-url "..."] [--allow-repeat] [--handoff]`

| 平台 | 脚本 | 通道与特殊参数 |
|---|---|---|
| 公众号长文 | `platforms/wechat-article.cjs`（API） / `platforms/wechat-article-browser.cjs`（网页） | API ≤20,000 字推草稿箱；超限或 `errcode 45166` 自动路由到网页通道 clipboard-only 粘贴（支持 `--collection` / `--do-settings`） |
| 知乎专栏 | `platforms/zhihu-article.cjs` | `--field` / `--column`；`execCommand` 优先退回 `clipboard` |
| 微博长文 | `platforms/weibo-article.cjs` | `--digest`（导语 ≤44 字）；停在「下一步」前 |
| 今日头条 | `platforms/toutiao-article.cjs` | 停在「预览并发布」前；原生 filechooser 上传封面 |
| B站专栏 | `platforms/bilibili-opus.cjs` | TipTap 两段式粘贴（`@@KITIMGnn@@` + PicGo 图床或 File 剪贴板替换）；无需 video `--tags` |
| 抖音文章 | `platforms/douyin-article.cjs` | `--digest`（摘要 ≤100 字）；停在「发布」前 |

### 人工通道（1 条）

- `xiaohongshu`：清单里声明 `via: manual`，不执行任何浏览器自动化，且 `lib/platform-urls.cjs` 对 `xiaohongshu.com` / `xhslink.com` / `xhs.cn` 零 HTTP 请求。

---

## 平台限制与软线速查（以注册表与脚本实际行为为准）

| 平台 | `image` | `video` | `longform` |
|---|---|---|---|
| **公众号** | 标题 ≤20，正文建议 ≤1265 字（>2200 UTF-8 字节本地预警，微信服务端超限报 `45166`；`preflight` 配 `bodyMaxBytes: 2200` 可硬拦），≤20 图 | — | 标题 ≤64，API 正文 ≤20000 字（超限走网页编辑器） |
| **抖音** | 标题 ≤30，正文软线 1000（建议 ≤900），≤35 图 | 标题 ≤30，正文软线 1000（建议 ≤900） | 标题 ≤30，正文 ≤20000（允许外链） |
| **视频号** | — | **短标题 ≤16（硬闸）**，正文软线 1000 | — |
| **B站** | — | 标题 ≤80，**`--tags` 必填** | 标题 ≤50，正文 ≤100000（允许外链，不要求 tags） |
| **知乎** | 想法正文软线，默认填独立标题框（传 `--title-in-body` 时并入首行） | 标题 ≤100 | 标题 ≤100（允许外链） |
| **微博** | 正文软线 2000（建议 900），话题 `#tag#` 双井号 | 无额外标题硬闸 | 标题 ≤32，正文 ≤90000（允许外链） |
| **今日头条** | — | — | 标题 ≤30（允许外链） |
