# publish-kit

多平台图文 / 视频 / 长文**自动填单**工具集。填完停在「发布」按钮前，**发布由你本人点击**。

支持 **15 条自动通道**（+ 1 条纯人工通道小红书）：

| 线 | 平台 | 脚本 |
|---|---|---|
| **视频 (5)** | 抖音 / B站 / 知乎 / 微博 / 视频号 | `douyin.cjs --kind video` · `bilibili.cjs` · `zhihu.cjs` · `weibo.cjs` · `shipinhao.cjs` |
| **图文 (4)** | 抖音 / 微博 / 知乎想法 / 公众号贴图 | `douyin.cjs --kind image` · `weibo-image.cjs` · `zhihu-pin.cjs` · `wechat.cjs`（API） |
| **长文 (6)** | 公众号 / 知乎 / 微博 / 今日头条 / B站专栏 / 抖音文章 | `wechat-article.cjs`（API ≤2万字） / `wechat-article-browser.cjs`（>2万字自动降级） · `zhihu-article.cjs` · `weibo-article.cjs` · `toutiao-article.cjs` · `bilibili-opus.cjs` · `douyin-article.cjs` |
| **人工 (1)** | 小红书 | 清单声明 `via: manual`（零自动化、零 HTTP） |

---

## 🚦 第一步永远是 init —— 不初始化，任何脚本都跑不起来

**没有 `config.yaml` 时，所有平台脚本会立刻报错退出。** 这是刻意设计的：
脚本需要知道你的运行通道（`playwright` / `ego`）、CDP 地址或空间前缀、内容领域、各平台分区，这些无法猜。

```bash
npm install
node bin/init.cjs                  # 生成 config.yaml（已进 .gitignore）
node bin/doctor.cjs --json         # 体检：浏览器 / 双通道探针 / 登录态
node bin/login.cjs 抖音 B站        # 打开要登录的平台，扫码
node bin/doctor.cjs --no-launch --json
```

> **给 AI agent 用这个包的话**：请读 [`AGENTS.md`](AGENTS.md) 或安装 [`skills/publish-kit/SKILL.md`](skills/publish-kit/SKILL.md)。
> 所有控制面 CLI（`doctor` / `login` / `init` / `channel-probe` / `publish-all` / `publish-manifest` / `convert`）
> 均支持 `--json` 并返回语义化 `exitCode`（`0/2/10/11/12/20/30`）与 `nextAction`。

---

## 🤖 Agent skill

仓库内置可直接安装的 skill（含 `--json` 单轮契约、7 条红线、15 通道速查与实测坑位）：

```
skills/publish-kit/
├── SKILL.md                      单轮 --json 契约 + 红线 + 15 通道速查
├── INSTALL.md                    安装说明
└── references/
    ├── commands.md               完整命令面（CLI/参数/退出码/硬限制）
    └── troubleshooting.md        排障详表与实测 DOM 坑位
```

装法（详见 `skills/publish-kit/INSTALL.md`）：

```bash
git clone https://github.com/chenzhaoxuan0/publish-kit.git && cd publish-kit && npm install
cp -r skills/publish-kit ~/.agents/skills/    # 或 ~/.claude/skills/
```

---

## ⚠️ 先读这一段：这是个参考实现，不是开箱即用的库

1. **平台选择器是中文字符串**：各平台改版会导致填单失败，需要改选择器；项目的价值在于把踩过的坑和判据都沉淀在脚本注释和 `lib/` 中。
2. **为「中文界面 + 单账号」场景设计**：英文界面跑不通。
3. **浏览器自动化存在平台风控风险**：请自行确认目标平台服务条款并承担相应后果。

---

## 核心设计契约

### 1. 绝不点击「发布」
所有浏览器脚本停在发布按钮前（`ego` 通道末步 `--handoff 1` 交还用户）；公众号 API 与网页通道均只推/存草稿箱。

### 2. 留空 ≠ 猜一个默认值
所有业务字段（分区 / 分类 / 合集 / 领域 / 配乐）未配置即跳过并告警，把选择权交回用户。

### 3. 非阻塞部分发布（Unbound-Gate）
默认 `--strict` 关闭：单个槽位物料缺失、台账已触达（`resumeSkipped`）或配额超限（`quotaSkipped`）时仅隔离该槽位，其余就绪槽位照常发布（`partial: true`、`failedSlots`）；可选封面与长文 `mediaDir` 缺失仅 WARN 并清空；支持 `bodyFallback` 兜底。需要全有或全无拦截时传 `--strict`。

### 4. 防重复与日配额守卫
- **5 态 `ALREADY_TOUCHED`**（`lib/ledger.cjs`）：`manual-handoff` / `filled` / `published` / `scheduled` / `sent_unconfirmed` 均拦截重填；其中 `sent_unconfirmed` 即使传 `--allow-repeat` 也绝不重试；支持 `--resume` 断点续跑。
- **单账号日配额**（`lib/quota-guard.cjs`）：可选按 `Asia/Shanghai` 日统计拦截，超限时可用 `--override-quota` 放行。

---

## 能力层与新特性

| 模块 | 做什么 |
|---|---|
| `lib/publish-all.cjs` + `bin/publish-manifest.cjs` | **3 泳道调度**：`apiLanes`（公众号并行不占浏览器）+ `browserLanes`（**默认并发 6**，`KIT_BROWSER_CONCURRENCY` 可覆盖，同平台串行）+ `exclusiveLanes`（单独串行）；长任务优先 |
| `lib/driver.cjs` + `lib/drivers/ego.cjs` + `lib/ego-direct.cjs` | **双驱动**：`playwright`（CDP Chrome）与 `ego`（Node 直调 `ego-browser.exe`，`globalThis.__KIT_ARGS__` 注入，无 PowerShell 冷启动 + Windows 自动窗口恢复） |
| `lib/exit-codes.cjs` + `lib/result-file.cjs` + `bin/channel-probe.cjs` | `--json` 语义退出码（`0/2/10/11/12/20/30`）+ 原子结果文件（`KIT_RESULT:`）+ 实时通道探针（`nav`/`eval`/`shot`） |
| `lib/md-to-wechat-html.cjs` + `lib/md-to-zhihu-html.cjs` + `bin/convert.cjs` | Markdown → 公众号内联 HTML / 知乎通用语义 HTML（含逐字完整性校验、`--allow-overflow`、参考文献 URL 剥离） |
| `lib/longform-channel.cjs` + `lib/picgo-upload.cjs` | 公众号长文 >20,000 字或 `errcode 45166` 自动降级网页粘贴；PicGo 图床上传（SHA-1 内容寻址缓存） |
| `lib/preflight.cjs` + `lib/guard.cjs` + `lib/text.cjs` | 起浏览器前图集连续性/图片文件头/`bodyMaxBytes: 2200` 体检、页面交割/物料守卫 |
| `lib/platform-urls.cjs` | 15 通道链接域名闸 + 小红书（`xiaohongshu.com` / `xhslink.com` / `xhs.cn`）零 HTTP 核验 |
| `lib/wait.cjs` / `lib/log.cjs` / `lib/shot.cjs` / `lib/diagnose.cjs` | 页面关闭快退 `waitFor`、`chunk` 可配 `fillLongText`、6s 降级截图、增量耗时倒序日志、6 级失败诊断 |
| `lib/zhihu-upload-gate.cjs` + `lib/bigfile-upload.cjs` | 知乎双判据传图门禁、>48MB 视频 CDP 原生直传 |

---

## 常用命令

```bash
# 统一入口（bin/publish.cjs）
npx publish-kit doctor --no-launch --json
npx publish-kit channel-probe --json
npx publish-kit convert wechat --in post.md --out post-wx.html --title "标题" --json

# 清单模式（推荐，支持图文/视频/长文）
node bin/publish-manifest.cjs docs/manifest.example.yaml --check-only --json
node bin/publish-manifest.cjs docs/manifest.example.yaml --dry-run --json
node bin/publish-manifest.cjs docs/manifest.example.yaml --resume --json

# 同物料并行
node bin/publish-all.cjs --platforms douyin,weibo,zhihu --kind image \
  --media ./cards --count 8 --title "标题" --body-file body.txt --json

# 离线自检（228 项，不连浏览器、不写 ./logs）
node selftest.cjs
```

完整长文 + 图文 + 视频清单模板见 [`docs/manifest.example.yaml`](docs/manifest.example.yaml)；演进矩阵见 [`docs/capability-matrix.md`](docs/capability-matrix.md)；配置文件模板见 [`config.example.yaml`](config.example.yaml)（含 `picgo`、`ledger`、`quota`、`runtime.driver`）。

---

## License

MIT，见 [LICENSE](LICENSE)。使用风险与合规提示见 [NOTICE](NOTICE)。
