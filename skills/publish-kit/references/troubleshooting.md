# publish-kit 排障详表

> 原则：**先读该平台脚本文件头的坑位注释**，再跑 `bin/channel-probe.cjs --json` 或 `bin/doctor.cjs --no-launch --json`，**不要靠反复实跑试探**。

---

## 环境与双通道层

| 现象 | 根因 | 处置 |
|---|---|---|
| `找不到 config.yaml`（exit 10） | 没跑 init | `node bin/init.cjs`（不要手工硬拼字段） |
| `连不上 CDP`（exit 20） | Chrome 没起 | `node bin/doctor.cjs`（不加 `--no-launch` 会自动拉起） |
| `端口被占用/拒绝访问` | 端口落在 Windows 保留段 | `netsh interface ipv4 show excludedportrange protocol=tcp` 查后换 `runtime.cdp_url` |
| `ego lite 最小化后填单假死` | 窗口最小化导致截图与输入事件挂起 | 编排器在有浏览器槽位时自动调 `bin/ego-window-restore.ps1`；单跑可先手动执行该脚本 |
| `Failed to connect to ego_cli` | ego lite 自动升级后守护进程未重连 | 重启 ego lite 客户端后再跑 `node bin/channel-probe.cjs --json` |
| `空间归用户 / hard stop` | 对已 `handOff()` 的 TaskSpace 再次操作 | 编排器自动换 `-r2/-r3` 新空间名；切勿调 `claimTaskSpace` |

---

## 部分模式与门禁（Unbound-Gate）

| 现象 | 根因 | 处置 |
|---|---|---|
| 缺单个槽位物料但其余平台仍运行 | 默认 `--strict` 为关闭，开启槽位级隔离 | 属预期行为：检查 JSON 中的 `partial: true`、`failedSlots`、`resumeSkipped`、`quotaSkipped`；要全有或全无请加 `--strict` |
| 缺封面或长文 `mediaDir` 没报错 | 可选封面与长文 `mediaDir` 已降级为 WARN 并清空字段 | 在平台后台人工补图；核心 `bodyFile` / `video` / `media` 缺失仍会隔离该槽位 |
| 分稿文件缺失但继续填单 | 触发了 `bodyFallback` 兜底 | 属于告警级别，发布前请人工复核兜底文案 |
| 短图文含外链或联系方式没被拦 | 默认仅 WARN，长文默认 `allowUrls: true` | 需硬拦截时在调用 `lib/preflight.cjs` 时传 `forbidUrls: true` / `forbidContacts: true` / `strict: true`（CLI `--strict` 仅控制编排层槽位/台账/配额隔离） |
| `sent_unconfirmed` 传 `--allow-repeat` 仍报错（exit 12） | 已触达提交但未确认结果的终态保护 | **严禁自动重试**！人工去平台后台确认是否已发出后再手动改台账 |

---

## 登录与诊断层

| 级别 / `exitCode` | 含义 | 处置 |
|---|---|---|
| `channel-dead` (`20`) | 通道整体不可用（CDP / ego / 导航 / 上下文销毁） | 停下修通道：`node bin/doctor.cjs` + `node bin/channel-probe.cjs --json` |
| `login-required` (`11`) | 登录态失效 / 公众号凭证或出口 IP 白名单 | `node bin/login.cjs <平台>` 让用户扫码（ego 在窗口内登录）；**禁止自动重试** |
| `content-rejected` (`10`) | 素材或文案违禁/超限 | 修改清单或物料；重试无意义 |
| `cosmetic` (`0`) | 仅截图超时/失败 | 填单其实已成，DOM 判据已过，无需重跑 |
| `retryable` (`30`) | 偶发失败（filechooser 吞点击 / 瞬时超时） | 编排器对幂等步骤自动重试 1 次；仍失败则人工核对 |

---

## 各平台实测 DOM 坑位与修法

### 抖音（`douyin.cjs` / `douyin-article.cjs` / `lib/douyin-*.cjs`）

- **图文逐张上传 + 缩略图计数**：批量多选在 6/6 与 1/6 间随机掉图；「已添加 N 张」文字统计的是队列而非已渲染节点，必须逐张传并数缩略图。
- **合集回读校验（`lib/douyin-album.cjs`）**：选择合集后通过 `readAlbumValue(page)` 读取 `.semi-select-selection-text` 校验是否真正落位，避免下拉假点击；翻页滚动后用 `elementFromPoint` 确认可点击。
- **配乐抽屉与搜索兜底（`lib/douyin-music.cjs`）**：先扫收藏 tab（`scanFavorites`），找不到且在时间预算内走 `searchMusicInPanel` 面板搜索兜底；hover 展开零尺寸「使用」按钮后通过 `verifyUseLanding`（`elementFromPoint`）确认命中，并在 `try/finally` 中关闭抽屉防止遮挡后续合集下拉。
- **话题单轮法（`lib/douyin-topics.cjs`）**：联想面板会回显浏览量为 0 的假候选，且需等连续两轮稳定后再匹配「精确名且浏览量 > 0」，配合 `Control+End` 移动光标。
- **抖音长文封面（`douyin-article.cjs`）**：点击「点击上传封面图」可能**直接唤起原生 filechooser** 而不弹中间层，因此点击前先挂 `waitForEvent('filechooser', { timeout: 4000 })`，没唤起再退回弹层 `pickFileWithRetry` + `COVER_LOCAL_TEXTS`。

### 知乎（`zhihu-pin.cjs` / `zhihu.cjs` / `zhihu-article.cjs` / `lib/zhihu-upload-gate.cjs`）

- **知乎想法上传计数门禁（`lib/zhihu-upload-gate.cjs`）**：`decideUploadAction` 要求 **真图渲染数与页面计数器同时达标**（`uploaded >= count && counter >= count`）才判 `ready`；`blobs > count * 2` 判 `abort`；连续 `isStalled` 判 `retry`。
- **弹层遮挡清理（`zhihu-pin.cjs`）**：输入/传图前通过 `dismissPopovers`（Escape + 聚焦/失焦清理）收掉遗留联想或话题浮层，防止 Draft.js 编辑器失去焦点。
- **视频另开新页**：与想法共用页面会互相冲掉表单，视频脚本一律开新页。
- **知乎专栏粘贴（`zhihu-article.cjs`）**：优先 `execCommand` 再退回 `clipboard`，避免 Draft.js 忽略直接写入的 `innerHTML`。

### 微博（`weibo-image.cjs` / `weibo.cjs` / `weibo-article.cjs`）

- **防误点发送按钮安全护栏（`weibo-image.cjs`）**：`applySafeAiDeclaration` 勾选「内容声明」前，先取页面「发送/发布」按钮坐标，用 `elementFromPoint` 校验目标 `!isSend` 且中心距离 **> 40px**（`minDist <= 40` 立即中止，绝不误触发送）。
- **严格 +1 补图**：`topUpImages` 仅在 `.wbpro-form` 等 composer 容器内统计缩略图，不足时点 `+` 严格逐张补齐。
- **双 `#tag#` 格式**：微博话题必须两端加 `#`（`#AI#`），单 `#` 服务端不识别。
- **视频分类与原生入口**：必须真实 `mouse.click` 配合 `resolveOpenFileChooser`（合成 click 会重置页）。

### B站（`bilibili.cjs` / `bilibili-opus.cjs`）

- **双比例封面预览与像素指纹（`bilibili.cjs`）**：先切「不同步，手动编辑」，分别切 `16:9` 与 `4:3` tab 上传；通过 `readCoverCanvasFingerprint` 采样预览画布中心 RGB 指纹，确认上传前后像素指纹变化后再点「完成/确定」。
- **通知权限弹窗**：上传前通过 `grantPermissions(['notifications'])` 预授权，防止浏览器级弹窗卡死。
- **B站专栏两段式粘贴（`bilibili-opus.cjs`）**：TipTap 不响应 `execCommand` 清场，先真键盘 `Ctrl+A + Backspace`；阶段①把 `<img>` 替换为 `@@KITIMGnn@@` 占位段一次粘入；阶段②优先经 `lib/picgo-upload.cjs` 上传 PicGo 取 `https` 直链（不可用时退回本地 `File` 剪贴板粘贴）逐张定点替换占位符，最后清理占位文本。

### 视频号（`shipinhao.cjs`）

- **shadowRoot 对话框关闭校验（`shipinhao.cjs`）**：wujie 微前端 DOM 在 `shadowRoot` 内；确认封面后用 `hasShadowDialogOpen` 递归遍历 `shadowRoot` 轮询确认弹窗已关闭（超时则补按 `Escape`），避免后续操作被遮罩拦截。
- **合规优先顺序（`runComplianceFirst`）**：上传视频后，**先**执行合集 → 位置（`hide_location`）→ AI 声明，**再**填短标题（硬闸 ≤16 字）与描述、传封面，避免表单区域重排或遮挡导致声明漏勾。
- **大文件 shadowRoot 注入**：>48MB 视频或封面直塞走 `lib/bigfile-upload.cjs` 穿透 `shadowRoot` 获取 `objectId`。

### 公众号（`wechat.cjs` / `wechat-article.cjs` / `wechat-article-browser.cjs`）

- **贴图 `45166` 与 2200 UTF-8 字节预警**：newspic 正文不仅建议 ≤1265 字符，中英/emoji 混排超过 **2200 UTF-8 字节**也可能触发 `errcode 45166`；`platforms/wechat.cjs` 当前按 2200 字节本地预警，调用 `lib/preflight.cjs` 传 `limits.bodyMaxBytes: 2200` 时可本地硬拦截。
- **长文 API → 网页自动降级**：`wechat-article.cjs` 在 API 正文 >20,000 字符或运行时出现 `errcode 45166`（由 `lib/longform-channel.cjs` `isLengthFailure` 判定）时，编排器自动降级到 `wechat-article-browser.cjs`。
- **网页编辑器仅允许 clipboard-only 粘贴**：`wechat-article-browser.cjs` 显式限定 `strategies: ['clipboard']`（`execCommand` 会导致 mp 编辑器存下双份正文），正文图片先经 `uploadContentImage` 转存 `mmbiz.qpic.cn` 再粘贴，最后只点「保存为草稿」。
- **`invalid ip`（40164）**：运行 `node platforms/wechat.cjs ip` 查当前出口 IP 并加入公众号基本配置 IP 白名单。

---

## 调试纪律

出现「逻辑看着对但结果恒为空/失败」时，**禁止在同一个假设上反复调参**：
1. 写探针脚本在真机上打印中间 DOM 状态与候选坐标；
2. 探针里直接 `import` 真实模块函数与页面状态同刻对照；
3. 每轮只改一处。
